//! Conformance against the shared unhandled-rejection corpus in `spec/`:
//! what `on_unhandled_rejection` hears once each host call has drained its
//! jobs. Rust's engine reports rejections as they happen, so it compares
//! `mod`.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use serde::Deserialize;
use xript_runtime::{
    create_runtime_from_value, HostBindings, RuntimeMode, RuntimeOptions, UnhandledRejection, UnhandledRejectionSink,
    XriptRuntime,
};

const CORPUS: &str = include_str!("../../../spec/rejection-tests.json");

#[derive(Deserialize)]
struct Corpus {
    manifest: serde_json::Value,
    cases: Vec<Case>,
}

#[derive(Deserialize)]
struct Case {
    name: String,
    #[serde(default)]
    mods: Vec<ModSpec>,
    steps: Vec<serde_json::Value>,
}

#[derive(Deserialize)]
struct ModSpec {
    name: String,
    source: String,
    exports: Option<Vec<String>>,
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
    serde_json::json!({ "xript": "0.10", "name": spec.name, "version": "1.0.0", "entry": entry }).to_string()
}

fn runtime(manifest: &serde_json::Value, mode: RuntimeMode, sink: Sink, heard: Arc<Mutex<Vec<UnhandledRejection>>>) -> XriptRuntime {
    let mut bindings = HostBindings::new();
    bindings.add_async_function("fail", |args: &[serde_json::Value]| {
        let message = args.first().and_then(|v| v.as_str()).unwrap_or("").to_string();
        async move { Err(message) }
    });
    let on_unhandled_rejection: Option<UnhandledRejectionSink> = match sink {
        Sink::None => None,
        Sink::Record => Some(Arc::new(move |rejection: &UnhandledRejection| heard.lock().unwrap().push(rejection.clone()))),
        Sink::Panic => Some(Arc::new(|_: &UnhandledRejection| panic!("sink"))),
    };
    create_runtime_from_value(
        manifest.clone(),
        RuntimeOptions { host_bindings: bindings, mode, on_unhandled_rejection, ..Default::default() },
    )
    .expect("runtime builds")
}

fn compare(heard: &[UnhandledRejection], expected: &[serde_json::Value]) -> Result<(), String> {
    let summary: Vec<(Option<String>, String, String)> =
        heard.iter().map(|r| (r.mod_id.clone(), r.name.clone(), r.message.clone())).collect();
    if heard.len() != expected.len() {
        return Err(format!("expected {} rejections, heard {:?}", expected.len(), summary));
    }
    for (i, (got, want)) in heard.iter().zip(expected).enumerate() {
        let got = serde_json::json!({ "mod": got.mod_id, "name": got.name, "message": got.message, "stack": got.stack });
        for key in ["mod", "name", "message", "stack"] {
            if let Some(value) = want.get(key)
                && got[key] != *value
            {
                return Err(format!("rejection {i} {key}: expected {value}, got {}", got[key]));
            }
        }
        if let Some(fragment) = want.get("messageContains").and_then(|v| v.as_str())
            && !got["message"].as_str().unwrap_or_default().contains(fragment)
        {
            return Err(format!("rejection {i} message {} lacks {fragment:?}", got["message"]));
        }
    }
    Ok(())
}

fn run_step(rt: &XriptRuntime, step: &serde_json::Value) -> Result<serde_json::Value, String> {
    let text = |key: &str| step.get(key).and_then(|v| v.as_str());
    if let Some(code) = text("execute") {
        return rt.execute(code).map(|r| r.value).map_err(|e| e.to_string());
    }
    if let Some(code) = text("executeAsync") {
        return pollster::block_on(rt.execute_async(code)).map(|r| r.value).map_err(|e| e.to_string());
    }
    if let (Some(owner), Some(export)) = (text("as"), text("invoke")) {
        let args: Vec<serde_json::Value> = step.get("args").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        return rt.invoke_mod_export(owner, export, &args).map_err(|e| e.to_string());
    }
    if let Some(load) = step.get("load") {
        let name = load["name"].as_str().unwrap_or_default();
        let entry = if load["module"].as_bool() == Some(true) {
            serde_json::json!({ "script": "main.js", "format": "module" })
        } else {
            serde_json::json!("main.js")
        };
        let manifest = serde_json::json!({ "xript": "0.10", "name": name, "version": "1.0.0", "entry": entry });
        let sources = HashMap::from([("main.js".to_string(), load["source"].as_str().unwrap_or_default().to_string())]);
        return pollster::block_on(rt.load_mod_async(&manifest.to_string(), sources, &HashSet::new(), None))
            .map(|_| serde_json::Value::Null)
            .map_err(|e| e.to_string());
    }
    Err(format!("unknown step kind: {step}"))
}

fn run_case(corpus: &Corpus, case: &Case, mode: RuntimeMode, sink: Sink) -> Result<(), String> {
    let heard = Arc::new(Mutex::new(Vec::new()));
    let rt = runtime(&corpus.manifest, mode, sink, heard.clone());
    for spec in &case.mods {
        rt.load_mod(&mod_manifest(spec), HashMap::from([("main.js".to_string(), spec.source.clone())]), &HashSet::new(), None)
            .map_err(|e| format!("loading {}: {e}", spec.name))?;
    }
    for (index, step) in case.steps.iter().enumerate() {
        heard.lock().unwrap().clear();
        let label = |detail: String| format!("step {index}: {detail}");
        let actual = run_step(&rt, step).map_err(label)?;
        if mode == RuntimeMode::Async {
            pollster::block_on(rt.idle());
        }
        if let Some(expected) = step.get("expect")
            && actual != *expected
        {
            return Err(label(format!("expected {expected}, got {actual}")));
        }
        if sink == Sink::Record {
            let expected = step.get("rejections").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            compare(&heard.lock().unwrap(), &expected).map_err(label)?;
        }
    }
    Ok(())
}

#[test]
fn rejection_corpus() {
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
    assert!(failures.is_empty(), "rejection corpus failures:\n{}", failures.join("\n"));
}

#[test]
fn no_sink_installs_no_tracker() {
    let corpus: Corpus = serde_json::from_str(CORPUS).expect("corpus parses");
    let rt = runtime(&corpus.manifest, RuntimeMode::Sync, Sink::None, Arc::default());
    let result = rt.execute("Promise.reject(new Error('floating')); 1").expect("runs");
    assert_eq!(result.value, serde_json::json!(1));
}
