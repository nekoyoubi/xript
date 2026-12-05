//! Conformance against the shared handler-failure corpus in `spec/`: what
//! `on_hook_error` hears, and what a fire returns when a handler returns a
//! promise. Rust settles promise results on its synchronous entry points, so
//! a `promise: true` step compares `settled` and `settledErrors`.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use serde::Deserialize;
use xript_runtime::{create_runtime_from_value, HookError, HookErrorSink, HostBindings, RuntimeMode, RuntimeOptions, XriptRuntime};

const CORPUS: &str = include_str!("../../../spec/hook-error-tests.json");

#[derive(Deserialize)]
struct Corpus {
    manifest: serde_json::Value,
    cases: Vec<Case>,
}

#[derive(Deserialize)]
struct Case {
    name: String,
    host: Option<String>,
    #[serde(default)]
    mods: Vec<ModSpec>,
    steps: Vec<serde_json::Value>,
}

#[derive(Deserialize)]
pub struct ModSpec {
    name: String,
    source: String,
    exports: Option<Vec<String>>,
    fills: Option<serde_json::Value>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Sink {
    None,
    Record,
    Panic,
}

fn mod_manifest(spec: &ModSpec) -> String {
    let entry = match &spec.exports {
        Some(exports) => {
            let declared: serde_json::Map<String, serde_json::Value> = exports
                .iter()
                .map(|name| (name.clone(), serde_json::json!({ "description": name })))
                .collect();
            serde_json::json!({ "script": "main.js", "exports": declared })
        }
        None => serde_json::json!("main.js"),
    };
    let mut manifest = serde_json::json!({ "xript": "0.10", "name": spec.name, "version": "1.0.0", "entry": entry });
    if let Some(fills) = &spec.fills {
        manifest["fills"] = fills.clone();
    }
    manifest.to_string()
}

fn runtime(manifest: &serde_json::Value, mode: RuntimeMode, sink: Sink, heard: Arc<Mutex<Vec<HookError>>>) -> XriptRuntime {
    let mut bindings = HostBindings::new();
    bindings.add_function("secret", |_: &[serde_json::Value]| Ok(serde_json::json!("s3cret")));
    let on_hook_error: Option<HookErrorSink> = match sink {
        Sink::None => None,
        Sink::Record => Some(Arc::new(move |error: &HookError| heard.lock().unwrap().push(error.clone()))),
        Sink::Panic => Some(Arc::new(|_: &HookError| panic!("sink"))),
    };
    create_runtime_from_value(
        manifest.clone(),
        RuntimeOptions { host_bindings: bindings, mode, on_hook_error, ..Default::default() },
    )
    .expect("runtime builds")
}

fn as_json(error: &HookError) -> serde_json::Value {
    serde_json::json!({
        "kind": error.kind.as_str(),
        "id": error.id,
        "phase": error.phase,
        "mod": error.mod_id,
        "name": error.name,
        "message": error.message,
        "stack": error.stack,
    })
}

fn compare_errors(heard: &[HookError], expected: &[serde_json::Value]) -> Result<(), String> {
    let summary: Vec<(String, String)> = heard.iter().map(|e| (e.name.clone(), e.message.clone())).collect();
    if heard.len() != expected.len() {
        return Err(format!("expected {} errors, heard {:?}", expected.len(), summary));
    }
    for (i, (got, want)) in heard.iter().zip(expected).enumerate() {
        let got = as_json(got);
        for key in ["kind", "id", "phase", "mod", "name", "message", "stack"] {
            if let Some(value) = want.get(key)
                && got[key] != *value
            {
                return Err(format!("error {i} {key}: expected {value}, got {}", got[key]));
            }
        }
        if let Some(fragment) = want.get("messageContains").and_then(|v| v.as_str())
            && !got["message"].as_str().unwrap_or_default().contains(fragment)
        {
            return Err(format!("error {i} message {} lacks {fragment:?}", got["message"]));
        }
    }
    Ok(())
}

fn fire_data(step: &serde_json::Value) -> (Option<String>, Option<serde_json::Value>) {
    (step.get("phase").and_then(|v| v.as_str()).map(str::to_string), step.get("data").cloned())
}

fn run_step(rt: &XriptRuntime, step: &serde_json::Value) -> Result<Option<Vec<serde_json::Value>>, String> {
    let (phase, data) = fire_data(step);
    let payload: Vec<serde_json::Value> = data.clone().into_iter().collect();
    let text = |key: &str| step.get(key).and_then(|v| v.as_str());
    let result = if let Some(hook) = text("fire") {
        match phase {
            Some(phase) => rt.fire_hook_phase(hook, &phase, data.as_ref()),
            None => rt.fire_hook(hook, &payload),
        }
    } else if let Some(hook) = text("fireAsync") {
        match phase {
            Some(phase) => pollster::block_on(rt.fire_hook_phase_async(hook, &phase, data.as_ref())),
            None => pollster::block_on(rt.fire_hook_async(hook, &payload)),
        }
    } else if let Some(event) = text("emit") {
        let payload: Vec<serde_json::Value> = step.get("payload").cloned().into_iter().collect();
        rt.emit(event, &payload)
    } else if let Some(event) = text("emitAsync") {
        let payload: Vec<serde_json::Value> = step.get("payload").cloned().into_iter().collect();
        pollster::block_on(rt.emit_async(event, &payload))
    } else if let Some(fragment) = text("fragment") {
        let lifecycle = text("lifecycle").unwrap_or_default();
        return rt.fire_fragment_hook(fragment, lifecycle, None).map(|_| None).map_err(|e| e.to_string());
    } else {
        return Err(format!("unknown step kind: {step}"));
    };
    result.map(Some).map_err(|e| e.to_string())
}

fn run_case(corpus: &Corpus, case: &Case, mode: RuntimeMode, sink: Sink) -> Result<(), String> {
    let heard = Arc::new(Mutex::new(Vec::new()));
    let rt = runtime(&corpus.manifest, mode, sink, heard.clone());
    if let Some(host) = &case.host {
        rt.execute(host).map_err(|e| format!("host script: {e}"))?;
    }
    for spec in &case.mods {
        rt.load_mod(&mod_manifest(spec), HashMap::from([("main.js".to_string(), spec.source.clone())]), &HashSet::new(), None)
            .map_err(|e| format!("loading {}: {e}", spec.name))?;
    }
    for (index, step) in case.steps.iter().enumerate() {
        heard.lock().unwrap().clear();
        let label = |detail: String| format!("step {index}: {detail}");
        let actual = run_step(&rt, step).map_err(label)?;
        let settles = step.get("promise").and_then(|v| v.as_bool()).unwrap_or(false);
        let (expect_key, errors_key) = if settles { ("settled", "settledErrors") } else { ("expect", "errors") };
        if let (Some(actual), Some(expected)) = (actual, step.get(expect_key)) {
            let actual = serde_json::Value::Array(actual);
            if actual != *expected {
                return Err(label(format!("expected {expected}, got {actual}")));
            }
        }
        if sink == Sink::Record {
            let expected = step.get(errors_key).and_then(|v| v.as_array()).cloned().unwrap_or_default();
            compare_errors(&heard.lock().unwrap(), &expected).map_err(label)?;
        }
    }
    Ok(())
}

#[test]
fn hook_error_corpus() {
    let corpus: Corpus = serde_json::from_str(CORPUS).expect("corpus parses");
    let mut failures = Vec::new();
    for mode in [RuntimeMode::Sync, RuntimeMode::Async] {
        for case in &corpus.cases {
            for sink in [Sink::None, Sink::Record, Sink::Panic] {
                if let Err(failure) = run_case(&corpus, case, mode, sink) {
                    failures.push(format!("{mode:?} {sink:?} {}: {failure}", case.name));
                }
            }
        }
    }
    assert!(failures.is_empty(), "hook error corpus failures:\n{}", failures.join("\n"));
}
