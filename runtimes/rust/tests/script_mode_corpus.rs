//! Conformance against the shared script-mode corpus in `spec/`: a classic
//! mod entry and host `execute` code run as sloppy-mode scripts, as they do in
//! every other runtime.

use std::collections::{HashMap, HashSet};

use serde_json::Value;
use xript_runtime::{create_runtime_from_value, RuntimeMode, RuntimeOptions};

const CORPUS: &str = include_str!("../../../spec/script-mode-tests.json");

const PROBE_MOD: &str = r#"{ "xript": "0.10", "name": "mode-probe", "version": "1.0.0", "entry": "main.js" }"#;

fn run_case(corpus: &Value, case: &Value, path: &str, mode: RuntimeMode) -> Result<(), String> {
    let rt = create_runtime_from_value(corpus["manifest"].clone(), RuntimeOptions { mode, ..Default::default() })
        .map_err(|e| format!("runtime: {e}"))?;
    let script = case["script"].as_str().unwrap();
    match path {
        "execute" if mode == RuntimeMode::Async => {
            pollster::block_on(rt.execute_async(script)).map_err(|e| format!("execute: {e}"))?;
        }
        "execute" => {
            rt.execute(script).map_err(|e| format!("execute: {e}"))?;
        }
        _ => {
            rt.load_mod(PROBE_MOD, HashMap::from([("main.js".to_string(), script.to_string())]), &HashSet::new(), None)
                .map_err(|e| format!("load: {e}"))?;
        }
    }
    let seen = rt.execute("seen").map_err(|e| format!("read: {e}"))?.value;
    if seen != case["expected"] {
        return Err(format!("got {seen}"));
    }
    Ok(())
}

fn run_corpus(mode: RuntimeMode) {
    let corpus: Value = serde_json::from_str(CORPUS).expect("the script-mode corpus is well-formed JSON");
    let mut failures = Vec::new();
    for case in corpus["cases"].as_array().unwrap() {
        for path in corpus["paths"].as_array().unwrap() {
            let path = path.as_str().unwrap();
            if let Err(failure) = run_case(&corpus, case, path, mode) {
                failures.push(format!("{} ({path}): {failure}", case["name"].as_str().unwrap()));
            }
        }
    }
    assert!(failures.is_empty(), "{mode:?} script-mode failures:\n{}", failures.join("\n"));
}

#[test]
fn classic_entries_and_host_code_run_sloppy() {
    run_corpus(RuntimeMode::Sync);
}

#[test]
fn classic_entries_and_host_code_run_sloppy_in_async_mode() {
    run_corpus(RuntimeMode::Async);
}
