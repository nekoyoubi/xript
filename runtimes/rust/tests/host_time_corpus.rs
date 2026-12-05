//! Counting host time against `timeout_ms`, checked against the shared corpus
//! every runtime answers to.

use std::collections::{HashMap, HashSet};
use std::time::Duration;

use serde_json::{json, Value};
use xript_runtime::{create_runtime_from_value, Callback, HostBindings, HostTime, RuntimeMode, RuntimeOptions, XriptError};

const CORPUS: &str = include_str!("../../../spec/host-time-tests.json");

fn bindings() -> HostBindings {
    let mut bindings = HostBindings::new();
    bindings.add_function("work", |args: &[Value]| {
        std::thread::sleep(Duration::from_millis(args[0].as_u64().unwrap_or(0)));
        Ok(Value::Null)
    });
    bindings.add_function("call", |args: &[Value]| {
        let callback = args.first().and_then(Callback::from_value).ok_or("no callback")?;
        Ok(callback.call(&[])?)
    });
    bindings.add_function("settle", |args: &[Value]| {
        let callback = args.first().and_then(Callback::from_value).ok_or("no callback")?;
        let retained = callback.retain().map_err(|e| e.to_string())?;
        Ok(pollster::block_on(retained.call_async(&[]))?)
    });
    bindings.add_async_function("wait", |args: &[Value]| {
        let ms = args[0].as_u64().unwrap_or(0);
        async move {
            let (sender, receiver) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(ms));
                let _ = sender.send(());
            });
            Waiting(receiver).await;
            Ok(Value::Null)
        }
    });
    bindings
}

/// Resolves once its sender has sent, re-checking whenever it is polled.
struct Waiting(std::sync::mpsc::Receiver<()>);

impl std::future::Future for Waiting {
    type Output = ();

    fn poll(self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<()> {
        match self.0.try_recv() {
            Ok(()) | Err(std::sync::mpsc::TryRecvError::Disconnected) => std::task::Poll::Ready(()),
            Err(std::sync::mpsc::TryRecvError::Empty) => {
                let waker = cx.waker().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(2));
                    waker.wake();
                });
                std::task::Poll::Pending
            }
        }
    }
}

fn outcome(result: Result<Value, XriptError>) -> Value {
    match result {
        Ok(value) => json!({ "value": value }),
        Err(XriptError::ExecutionLimit { limit }) if limit == "timeout_ms" => json!("limit"),
        Err(other) => json!({ "error": other.to_string() }),
    }
}

fn run_case(corpus: &Value, case: &Value, mode: RuntimeMode) -> Option<String> {
    let name = case["name"].as_str().unwrap_or_default();
    let host_time = if case["countHostTime"].as_bool() == Some(false) { HostTime::Excluded } else { HostTime::Counted };
    let rt = create_runtime_from_value(
        corpus["base"].clone(),
        RuntimeOptions { host_bindings: bindings(), host_time, mode, ..Default::default() },
    )
    .expect("host manifest loads");
    let actual = if let Some(script) = case["script"].as_str() {
        outcome(rt.execute(script).map(|result| result.value))
    } else {
        let entry = if case["module"].as_bool() == Some(true) {
            json!({ "script": "main.js", "format": "module" })
        } else {
            json!("main.js")
        };
        let manifest = json!({ "xript": "0.10", "name": "timed", "version": "1.0.0", "entry": entry });
        let sources = HashMap::from([("main.js".to_string(), case["source"].as_str().unwrap().to_string())]);
        rt.load_mod(&manifest.to_string(), sources, &HashSet::new(), None).expect("mod loads");
        outcome(pollster::block_on(rt.invoke_mod_export_async("timed", "go", &[])))
    };
    (actual != case["expect"]).then(|| format!("{name} ({mode:?})\n  got {actual}"))
}

fn run_corpus(mode: RuntimeMode) {
    let corpus: Value = serde_json::from_str(CORPUS).expect("corpus parses");
    let failures: Vec<String> = corpus["cases"]
        .as_array()
        .expect("cases")
        .iter()
        .filter(|case| case["requires"].as_str() != Some("pending") || mode == RuntimeMode::Async)
        .filter_map(|case| run_case(&corpus, case, mode))
        .collect();
    assert!(failures.is_empty(), "{} failing case(s):\n{}", failures.len(), failures.join("\n"));
}

fn retained_awaiting(host_time: HostTime) -> Result<Value, xript_runtime::CallbackError> {
    let kept: std::sync::Arc<std::sync::Mutex<Option<xript_runtime::RetainedCallback>>> = Default::default();
    let mut host = bindings();
    let keep_in = kept.clone();
    host.add_function("keep", move |args: &[Value]| {
        let callback = args.first().and_then(Callback::from_value).ok_or("no callback")?;
        *keep_in.lock().unwrap() = Some(callback.retain().map_err(|e| e.to_string())?);
        Ok(Value::Null)
    });
    let mut manifest: Value = serde_json::from_str::<Value>(CORPUS).unwrap()["base"].clone();
    manifest["bindings"]["keep"] = json!({
        "description": "Retains the callback it is given.",
        "params": [{ "name": "fn", "type": "function", "retain": true }]
    });
    let rt = create_runtime_from_value(
        manifest,
        RuntimeOptions { host_bindings: host, host_time, mode: RuntimeMode::Async, ..Default::default() },
    )
    .unwrap();
    rt.execute("keep(async function () { await wait(300); return 'settled'; })").unwrap();
    let retained = kept.lock().unwrap().clone().unwrap();
    pollster::block_on(retained.call_async(&[]))
}

#[test]
fn a_retained_async_callback_parked_past_its_budget_settles_when_host_time_is_excluded() {
    assert_eq!(retained_awaiting(HostTime::Excluded).unwrap(), json!("settled"));
    assert_eq!(retained_awaiting(HostTime::Counted).unwrap_err().reason(), "limit");
}

#[test]
fn every_corpus_case_holds() {
    run_corpus(RuntimeMode::Sync);
}

#[test]
fn every_corpus_case_holds_in_async_mode() {
    run_corpus(RuntimeMode::Async);
}
