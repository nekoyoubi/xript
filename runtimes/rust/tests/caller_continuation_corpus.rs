//! Caller identity across promise continuations, checked against the shared
//! corpus every runtime answers to.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Waker};

use serde_json::{json, Value};
use xript_runtime::{create_runtime_from_value, HostBindings, HostCallInfo, RuntimeMode, RuntimeOptions};

const CORPUS: &str = include_str!("../../../spec/caller-continuation-tests.json");

#[derive(Default)]
struct Held {
    settled: bool,
    waker: Option<Waker>,
}

/// A host future that stays pending until the harness settles it.
struct Later(Arc<Mutex<Held>>);

impl Future for Later {
    type Output = Result<Value, String>;

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        let mut held = self.0.lock().unwrap();
        if held.settled {
            return Poll::Ready(Ok(Value::Null));
        }
        held.waker = Some(cx.waker().clone());
        Poll::Pending
    }
}

fn runnable(case: &Value, mode: RuntimeMode) -> bool {
    match case["requires"].as_str() {
        Some("pending") => mode == RuntimeMode::Async,
        _ => true,
    }
}

fn run_case(corpus: &Value, case: &Value, mode: RuntimeMode) -> Vec<String> {
    let name = case["name"].as_str().unwrap_or_default();
    let log: Arc<Mutex<Vec<String>>> = Arc::default();
    let held: Arc<Mutex<Vec<Arc<Mutex<Held>>>>> = Arc::default();
    let mut bindings = HostBindings::new();
    let who_log = log.clone();
    bindings.add_function_with_caller("who", move |info: &HostCallInfo, args: &[Value]| {
        let tag = args.first().and_then(Value::as_str).unwrap_or_default();
        let owner = info.mod_id.clone().unwrap_or_else(|| "null".into());
        who_log.lock().unwrap().push(format!("{tag}={owner}"));
        Ok(Value::Null)
    });
    let later_held = held.clone();
    bindings.add_async_function("later", move |_args| {
        let slot = Arc::new(Mutex::new(Held::default()));
        later_held.lock().unwrap().push(slot.clone());
        Later(slot)
    });
    let capabilities: Vec<String> = case["capabilities"]
        .as_array()
        .map(|caps| caps.iter().filter_map(Value::as_str).map(String::from).collect())
        .unwrap_or_default();
    let rt = create_runtime_from_value(
        corpus["base"].clone(),
        RuntimeOptions { host_bindings: bindings, mode, capabilities: capabilities.clone(), ..Default::default() },
    )
    .expect("host manifest loads");

    let granted: HashSet<String> = capabilities.into_iter().collect();
    for module in case["mods"].as_array().into_iter().flatten() {
        let mod_name = module["name"].as_str().unwrap();
        let manifest = json!({ "xript": "0.10", "name": mod_name, "version": "1.0.0", "entry": "main.js" });
        let sources = HashMap::from([("main.js".to_string(), module["source"].as_str().unwrap().to_string())]);
        rt.load_mod(&manifest.to_string(), sources, &granted, None)
            .unwrap_or_else(|e| panic!("{name}: loading {mod_name} failed: {e}"));
    }

    let mut failures = Vec::new();
    for (index, step) in case["steps"].as_array().unwrap().iter().enumerate() {
        let label = format!("{name} ({mode:?}) / step {index}: {step}");
        if let Some(mod_name) = step.get("invoke").and_then(Value::as_str) {
            if let Err(error) = rt.invoke_mod_export(mod_name, step["export"].as_str().unwrap(), &[]) {
                failures.push(format!("{label}\n  failed: {error}"));
            }
        } else if let Some(event) = step.get("emit").and_then(Value::as_str) {
            if let Err(error) = rt.emit(event, &[]) {
                failures.push(format!("{label}\n  failed: {error}"));
            }
        } else if let Some(hook) = step.get("fire").and_then(Value::as_str) {
            if let Err(error) = rt.fire_hook(hook, &[]) {
                failures.push(format!("{label}\n  failed: {error}"));
            }
        } else if step.get("settle").is_some() {
            for slot in held.lock().unwrap().drain(..) {
                let mut slot = slot.lock().unwrap();
                slot.settled = true;
                if let Some(waker) = slot.waker.take() {
                    waker.wake();
                }
            }
            pollster::block_on(rt.idle());
        } else if let Some(expected) = step.get("expect").and_then(Value::as_array) {
            let mut actual: Vec<String> = std::mem::take(&mut *log.lock().unwrap());
            let mut expected: Vec<String> = expected.iter().map(|e| e.as_str().unwrap().to_string()).collect();
            if step["unordered"].as_bool() == Some(true) {
                actual.sort();
                expected.sort();
            }
            if actual != expected {
                failures.push(format!("{label}\n  got {actual:?}"));
            }
        } else {
            failures.push(format!("{label}\n  unknown step kind"));
        }
    }
    failures
}

fn run_corpus(mode: RuntimeMode) {
    let corpus: Value = serde_json::from_str(CORPUS).expect("corpus parses");
    let cases = corpus["cases"].as_array().expect("cases");
    assert!(!cases.is_empty());
    let failures: Vec<String> = cases
        .iter()
        .filter(|case| runnable(case, mode))
        .flat_map(|case| run_case(&corpus, case, mode))
        .collect();
    assert!(failures.is_empty(), "{} failing step(s):\n{}", failures.len(), failures.join("\n"));
}

#[test]
fn every_corpus_case_holds() {
    run_corpus(RuntimeMode::Sync);
}

#[test]
fn every_corpus_case_holds_in_async_mode() {
    run_corpus(RuntimeMode::Async);
}
