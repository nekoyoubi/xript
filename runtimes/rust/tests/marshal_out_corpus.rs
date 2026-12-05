//! Conformance against the shared sandbox-to-host marshalling corpus in `spec/`.
//!
//! A script value crossing out to the host is data. A script function carries
//! nothing across and must never reach the host as something callable, so it
//! marshals to null at the top level and as an array element and is omitted as
//! an object property, exactly as JSON serialization renders the same shape.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use serde::Deserialize;

use xript_runtime::{
    create_async_runtime_from_value, create_runtime, create_runtime_from_value, Callback, ConsoleHandler, HostBindings, RuntimeOptions,
};

const CORPUS: &str = include_str!("../../../spec/marshal-out-tests.json");

const MANIFEST: &str = r#"{ "xript": "0.1", "name": "marshal-out-probe" }"#;

#[derive(Deserialize)]
struct Corpus {
    cases: Vec<Case>,
}

#[derive(Deserialize)]
struct Case {
    name: String,
    script: String,
    expected: serde_json::Value,
}

#[test]
fn marshal_out_corpus() {
    let corpus: Corpus = serde_json::from_str(CORPUS).expect("corpus parses");
    let mut failures = Vec::new();

    for case in corpus.cases {
        let runtime = create_runtime(
            MANIFEST,
            RuntimeOptions { host_bindings: HostBindings::new(), ..Default::default() },
        )
        .expect("runtime builds");
        match runtime.execute(&case.script) {
            Ok(result) if result.value == case.expected => {}
            Ok(result) => failures.push(format!("{}: expected {}, got {}", case.name, case.expected, result.value)),
            Err(error) => failures.push(format!("{}: {error}", case.name)),
        }
    }

    assert!(failures.is_empty(), "marshal-out corpus failures:\n{}", failures.join("\n"));
}

#[derive(Deserialize)]
struct NoticeCorpus {
    notices: Notices,
}

#[derive(Deserialize)]
struct Notices {
    manifest: serde_json::Value,
    #[serde(rename = "mod")]
    mod_manifest: serde_json::Value,
    cases: Vec<NoticeCase>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NoticeCase {
    name: String,
    steps: Vec<serde_json::Map<String, serde_json::Value>>,
    export_returns: Option<String>,
    result: Option<serde_json::Value>,
    notices: Vec<String>,
}

/// The corpus bindings: `keep` holds on to the callback marker it receives
/// and `giveBack` hands it back, after the call that received it has ended.
fn notice_bindings() -> HostBindings {
    let held = Arc::new(Mutex::new(serde_json::Value::Null));
    let mut bindings = HostBindings::new();
    bindings.add_function("sink", |_: &[serde_json::Value]| Ok(serde_json::Value::Null));
    bindings.add_function("call", |args: &[serde_json::Value]| {
        let callback = args.first().and_then(Callback::from_value).ok_or("call(): expected a function")?;
        callback.call(&[]).map_err(|error| error.to_string())?;
        Ok(serde_json::Value::Null)
    });
    let kept = held.clone();
    bindings.add_function("keep", move |args: &[serde_json::Value]| {
        *kept.lock().unwrap() = args.first().cloned().unwrap_or_default();
        Ok(serde_json::Value::Null)
    });
    bindings.add_function("giveBack", move |_: &[serde_json::Value]| Ok(held.lock().unwrap().clone()));
    bindings.add_function("echo", |args: &[serde_json::Value]| Ok(args.first().cloned().unwrap_or_default()));
    bindings.add_function("lookalike", |_: &[serde_json::Value]| {
        Ok(serde_json::json!({ xript_runtime::CALLBACK_MARKER: "1:0:1:lookalike" }))
    });
    bindings
}

fn run_notice_case(
    notices: &Notices,
    case: &NoticeCase,
    async_mode: bool,
) -> Result<(Vec<String>, Option<serde_json::Value>), String> {
    let warned = Arc::new(Mutex::new(Vec::new()));
    let sink = warned.clone();
    let console = ConsoleHandler { warn: Box::new(move |line| sink.lock().unwrap().push(line.to_string())), ..Default::default() };
    let options = RuntimeOptions { host_bindings: notice_bindings(), console, ..Default::default() };
    let rt = match async_mode {
        true => create_async_runtime_from_value(notices.manifest.clone(), options),
        false => create_runtime_from_value(notices.manifest.clone(), options),
    }
    .map_err(|e| format!("runtime builds: {e}"))?;
    if let Some(returns) = &case.export_returns {
        let entry = notices.mod_manifest["entry"]["script"].as_str().unwrap().to_string();
        let source = format!("xript.exports.register('make', function () {{ return {returns}; }});");
        rt.load_mod(&notices.mod_manifest.to_string(), HashMap::from([(entry, source)]), &HashSet::new(), None)
            .map_err(|e| format!("mod loads: {e}"))?;
    }
    let mut last = None;
    for step in &case.steps {
        let (kind, arg) = step.iter().next().ok_or("an empty step")?;
        let arg = arg.as_str().ok_or("a step names a string")?;
        let failed = |e: xript_runtime::XriptError| format!("{kind}: {e}");
        match (kind.as_str(), async_mode) {
            ("execute", false) => last = Some(rt.execute(arg).map_err(failed)?.value),
            ("execute", true) => {
                last = Some(pollster::block_on(rt.execute_async(&format!("return ({arg});"))).map_err(failed)?.value)
            }
            ("export", false) => drop(rt.invoke_export(arg, &[]).map_err(failed)?),
            ("export", true) => drop(pollster::block_on(rt.invoke_export_async(arg, &[])).map_err(failed)?),
            ("hook", false) => drop(rt.fire_hook(arg, &[]).map_err(failed)?),
            ("hook", true) => drop(pollster::block_on(rt.fire_hook_async(arg, &[])).map_err(failed)?),
            ("emit", false) => drop(rt.emit(arg, &[]).map_err(failed)?),
            ("emit", true) => drop(pollster::block_on(rt.emit_async(arg, &[])).map_err(failed)?),
            (other, _) => return Err(format!("unknown step {other}")),
        }
    }
    let warned = warned.lock().unwrap().clone();
    Ok((warned, last))
}

#[test]
fn crossing_notice_corpus() {
    let corpus: NoticeCorpus = serde_json::from_str(CORPUS).expect("corpus parses");
    let mut failures = Vec::new();
    for case in &corpus.notices.cases {
        for async_mode in [false, true] {
            let name = format!("{} ({})", case.name, if async_mode { "async" } else { "sync" });
            match run_notice_case(&corpus.notices, case, async_mode) {
                Ok((warned, last)) => {
                    if warned != case.notices {
                        failures.push(format!("{name}: warned {:?}, expected {:?}", warned, case.notices));
                    }
                    if let Some(result) = &case.result
                        && last.as_ref() != Some(result)
                    {
                        failures.push(format!("{name}: result {:?}, expected {result}", last));
                    }
                }
                Err(error) => failures.push(format!("{name}: {error}")),
            }
        }
    }
    assert!(failures.is_empty(), "crossing notice failures:\n{}", failures.join("\n"));
}

#[derive(Deserialize)]
struct CrossingCorpus {
    crossings: Crossings,
}

#[derive(Deserialize)]
struct Crossings {
    manifest: serde_json::Value,
    #[serde(rename = "mod")]
    mod_manifest: serde_json::Value,
    cases: Vec<CrossingCase>,
}

#[derive(Deserialize)]
struct CrossingCase {
    name: String,
    value: String,
    paths: Option<Vec<String>>,
    expected: Option<serde_json::Value>,
    #[serde(default)]
    limit: bool,
    #[serde(default)]
    stack: bool,
}

/// Takes `stack` out of a read value, failing unless it was a string.
fn without_stack(mut value: serde_json::Value) -> Result<serde_json::Value, String> {
    match value.as_object_mut().and_then(|fields| fields.remove("stack")) {
        Some(serde_json::Value::String(_)) => Ok(value),
        other => Err(format!("stack {other:?}")),
    }
}

const CROSSING_PATHS: [&str; 5] = ["execute", "export", "hook", "event", "argument"];

fn read_through_path(crossings: &Crossings, path: &str, value: &str) -> Result<serde_json::Value, xript_runtime::XriptError> {
    let received = Arc::new(Mutex::new(Vec::<serde_json::Value>::new()));
    let sink = received.clone();
    let mut bindings = HostBindings::new();
    bindings.add_function("sink", move |args: &[serde_json::Value]| {
        sink.lock().unwrap().push(args.first().cloned().unwrap_or_default());
        Ok(serde_json::Value::Null)
    });
    let rt = create_runtime_from_value(crossings.manifest.clone(), RuntimeOptions { host_bindings: bindings, ..Default::default() })?;
    match path {
        "execute" => Ok(rt.execute(&format!("({value})"))?.value),
        "export" => {
            let entry = crossings.mod_manifest["entry"]["script"].as_str().unwrap().to_string();
            let source = format!("xript.exports.register('make', function () {{ return ({value}); }});");
            rt.load_mod(&crossings.mod_manifest.to_string(), HashMap::from([(entry, source)]), &HashSet::new(), None)?;
            rt.invoke_export("make", &[])
        }
        "hook" => {
            rt.execute(&format!("hooks.probe(function () {{ return ({value}); }})"))?;
            Ok(rt.fire_hook("probe", &[])?.into_iter().next().unwrap_or_default())
        }
        "event" => {
            rt.execute(&format!("events.on('probed', function () {{ return ({value}); }})"))?;
            Ok(rt.emit("probed", &[])?.into_iter().next().unwrap_or_default())
        }
        _ => {
            rt.execute(&format!("sink({value})"))?;
            Ok(received.lock().unwrap().first().cloned().unwrap_or_default())
        }
    }
}

#[test]
fn outbound_crossing_corpus() {
    let corpus: CrossingCorpus = serde_json::from_str(CORPUS).expect("corpus parses");
    let mut failures = Vec::new();
    for case in &corpus.crossings.cases {
        let paths: Vec<&str> = case.paths.as_ref().map_or(CROSSING_PATHS.to_vec(), |paths| paths.iter().map(String::as_str).collect());
        for path in paths {
            let name = format!("{} ({path})", case.name);
            let outcome = read_through_path(&corpus.crossings, path, &case.value);
            let outcome = match outcome {
                Ok(value) if case.stack => match without_stack(value) {
                    Ok(value) => Ok(value),
                    Err(error) => {
                        failures.push(format!("{name}: {error}"));
                        continue;
                    }
                },
                other => other,
            };
            match (outcome, case.limit) {
                (Err(xript_runtime::XriptError::ExecutionLimit { .. }), true) => {}
                (outcome, true) => failures.push(format!("{name}: expected the execution limit, got {outcome:?}")),
                (Ok(value), false) if Some(&value) == case.expected.as_ref() => {}
                (outcome, false) => failures.push(format!("{name}: expected {:?}, got {outcome:?}", case.expected)),
            }
        }
    }
    assert!(failures.is_empty(), "outbound crossing failures:\n{}", failures.join("\n"));
}
