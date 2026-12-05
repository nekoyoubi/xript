//! The globals a sandbox promises, checked against the shared corpus in
//! `spec/globals-tests.json` in both execution modes.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use serde_json::{json, Value};
use xript_runtime::{create_runtime_from_value, HostBindings, HostFn, RuntimeMode, RuntimeOptions, XriptRuntime};

const CORPUS: &str = include_str!("../../../spec/globals-tests.json");

fn corpus() -> Value {
    serde_json::from_str(CORPUS).expect("the globals corpus is well-formed JSON")
}

fn names(list: &Value) -> Vec<String> {
    list.as_array().unwrap().iter().map(|n| n.as_str().unwrap().to_string()).collect()
}

fn runtime(corpus: &Value, mode: RuntimeMode) -> XriptRuntime {
    let mut members: HashMap<String, HostFn> = HashMap::new();
    members.insert("ping".into(), Arc::new(|_args: &[Value]| Ok(json!("pong"))));
    let mut bindings = HostBindings::new();
    bindings.add_namespace("probe", members);
    create_runtime_from_value(
        corpus["manifest"].clone(),
        RuntimeOptions { host_bindings: bindings, mode, ..Default::default() },
    )
    .expect("runtime builds")
}

fn check_lists(mode: RuntimeMode) {
    let corpus = corpus();
    let rt = runtime(&corpus, mode);
    let own = names(&rt.execute("Object.getOwnPropertyNames(globalThis)").unwrap().value);
    let mut failures = Vec::new();
    for name in names(&corpus["present"]) {
        if !own.contains(&name) {
            failures.push(format!("missing {name}"));
        }
    }
    for name in names(&corpus["absent"]) {
        if own.contains(&name) {
            failures.push(format!("unexpected {name}"));
        }
        let kind = rt.execute(&format!("typeof {name}")).unwrap().value;
        if kind != json!("undefined") {
            failures.push(format!("typeof {name} is {kind}"));
        }
    }
    let decided: HashSet<String> = names(&corpus["present"]).into_iter().chain(names(&corpus["engineDependent"])).collect();
    for name in &own {
        if !decided.contains(name) {
            failures.push(format!("undecided {name}"));
        }
    }
    assert!(failures.is_empty(), "{mode:?}: {failures:#?}");
}

fn check_cases(mode: RuntimeMode) {
    let corpus = corpus();
    let mut failures = Vec::new();
    for case in corpus["cases"].as_array().unwrap() {
        let rt = runtime(&corpus, mode);
        let name = case["name"].as_str().unwrap();
        match rt.execute(case["script"].as_str().unwrap()) {
            Ok(result) if result.value == case["expected"] => {}
            Ok(result) => failures.push(format!("{name}: got {}", result.value)),
            Err(e) => failures.push(format!("{name}: error {e}")),
        }
    }
    for case in corpus["asyncCases"].as_array().unwrap() {
        let rt = runtime(&corpus, mode);
        let name = case["name"].as_str().unwrap();
        match pollster::block_on(rt.execute_async(case["body"].as_str().unwrap())) {
            Ok(result) if result.value == case["expected"] => {}
            Ok(result) => failures.push(format!("async {name}: got {}", result.value)),
            Err(e) => failures.push(format!("async {name}: error {e}")),
        }
    }
    assert!(failures.is_empty(), "{mode:?}: {failures:#?}");
}

#[test]
fn globals_match_the_contract() {
    check_lists(RuntimeMode::Sync);
}

#[test]
fn globals_match_the_contract_in_async_mode() {
    check_lists(RuntimeMode::Async);
}

#[test]
fn global_cases_hold() {
    check_cases(RuntimeMode::Sync);
}

#[test]
fn global_cases_hold_in_async_mode() {
    check_cases(RuntimeMode::Async);
}
