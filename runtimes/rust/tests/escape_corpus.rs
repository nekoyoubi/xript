//! Every constructor chain a script can walk ends at a `Function` that refuses
//! to compile a string, checked against the shared escape corpus.

use std::collections::HashMap;
use std::sync::Arc;

use serde_json::{json, Value};
use xript_runtime::{create_runtime_from_value, Callback, HostBindings, HostFn, RuntimeMode, RuntimeOptions};

const CORPUS: &str = include_str!("../../../spec/escape-tests.json");

fn probe() -> HostBindings {
    let mut members: HashMap<String, HostFn> = HashMap::new();
    members.insert(
        "data".into(),
        Arc::new(|_args: &[Value]| Ok(json!({ "list": [1, { "k": "v" }] }))),
    );
    members.insert(
        "fail".into(),
        Arc::new(|_args: &[Value]| Err("host failure".to_string())),
    );
    members.insert(
        "call".into(),
        Arc::new(|args: &[Value]| {
            let path = args[0].as_array().cloned().unwrap_or_default();
            let call_args = args[1].as_array().cloned().unwrap_or_default();
            let mut target = &args[2 + path[0].as_u64().unwrap() as usize];
            for step in &path[1..] {
                target = match step {
                    Value::String(key) => &target[key.as_str()],
                    other => &target[other.as_u64().unwrap() as usize],
                };
            }
            let callback = Callback::from_value(target).ok_or("not a callback")?;
            Ok(callback.call(&call_args)?)
        }),
    );
    let mut bindings = HostBindings::new();
    bindings.add_namespace("probe", members);
    bindings
}

#[test]
fn every_constructor_chain_is_blocked() {
    run_corpus(RuntimeMode::Sync);
}

#[test]
fn every_constructor_chain_is_blocked_in_async_mode() {
    run_corpus(RuntimeMode::Async);
}

fn run_corpus(mode: RuntimeMode) {
    let corpus: Value = serde_json::from_str(CORPUS).expect("the escape corpus is well-formed JSON");
    let template = corpus["template"].as_str().unwrap();
    let cases = corpus["cases"].as_array().unwrap();
    assert!(!cases.is_empty());

    let mut failures = Vec::new();
    for entry in cases {
        let name = entry["name"].as_str().unwrap();
        let script = template.replace("EXPR", entry["expr"].as_str().unwrap());
        let runtime = create_runtime_from_value(
            corpus["manifest"].clone(),
            RuntimeOptions {
                host_bindings: probe(),
                mode,
                ..Default::default()
            },
        )
        .unwrap();
        match runtime.execute(&script) {
            Ok(result) if result.value == json!("blocked") => {}
            Ok(result) => failures.push(format!("{name}: {}", result.value)),
            Err(e) => failures.push(format!("{name}: error {e}")),
        }
    }
    assert!(failures.is_empty(), "{failures:#?}");
}

fn waiting() -> HostBindings {
    let mut bindings = HostBindings::new();
    bindings.add_async_function("wait", |args: &[Value]| {
        let ms = args.first().and_then(Value::as_u64).unwrap_or(0);
        async move {
            let deadline = std::time::Instant::now() + std::time::Duration::from_millis(ms);
            std::future::poll_fn(|cx| {
                if std::time::Instant::now() >= deadline {
                    return std::task::Poll::Ready(());
                }
                cx.waker().wake_by_ref();
                std::task::Poll::Pending
            })
            .await;
            Ok(Value::Null)
        }
    });
    bindings
}

fn continuations_stop(mode: RuntimeMode) {
    let corpus: Value = serde_json::from_str(CORPUS).unwrap();
    let section = &corpus["continuations"];
    let mut failures = Vec::new();
    for entry in section["cases"].as_array().unwrap() {
        let name = entry["name"].as_str().unwrap();
        let runtime = create_runtime_from_value(
            section["manifest"].clone(),
            RuntimeOptions { host_bindings: waiting(), mode, ..Default::default() },
        )
        .unwrap();
        let outlives = entry["outlives"].as_bool() == Some(true);
        match pollster::block_on(runtime.execute_async(entry["script"].as_str().unwrap())) {
            Err(xript_runtime::XriptError::ExecutionLimit { limit }) if limit == "timeout_ms" => {}
            Ok(_) if outlives => {
                pollster::block_on(runtime.idle());
                match runtime.execute("1 + 1") {
                    Ok(result) if result.value == 2 => {}
                    other => failures.push(format!("{name}: after idle, {other:?}")),
                }
            }
            other => failures.push(format!("{name}: {other:?}")),
        }
    }
    assert!(failures.is_empty(), "{failures:#?}");
}

#[test]
fn idle_stops_a_continuation_that_outlived_its_call_and_reports_it() {
    let corpus: Value = serde_json::from_str(CORPUS).unwrap();
    let heard: Arc<std::sync::Mutex<Vec<xript_runtime::UnhandledRejection>>> = Arc::default();
    let sink_heard = heard.clone();
    let runtime = create_runtime_from_value(
        corpus["continuations"]["manifest"].clone(),
        RuntimeOptions {
            host_bindings: waiting(),
            mode: RuntimeMode::Async,
            on_unhandled_rejection: Some(Arc::new(move |r: &xript_runtime::UnhandledRejection| {
                sink_heard.lock().unwrap().push(r.clone())
            })),
            ..Default::default()
        },
    )
    .unwrap();
    let returned = pollster::block_on(runtime.execute_async("wait(20).then(function () { while (true) {} }); return 1;"));
    assert_eq!(returned.unwrap().value, 1);
    pollster::block_on(runtime.idle());
    let heard = heard.lock().unwrap();
    assert_eq!(heard.len(), 1, "{heard:?}");
    assert!(heard[0].message.contains("interrupted"), "{:?}", heard[0]);
    assert_eq!(runtime.execute("1 + 1").unwrap().value, 2);
}

#[test]
fn every_runaway_continuation_is_stopped() {
    continuations_stop(RuntimeMode::Sync);
}

#[test]
fn every_runaway_continuation_is_stopped_in_async_mode() {
    continuations_stop(RuntimeMode::Async);
}
