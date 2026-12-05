//! A host's own scripts compiled to bytecode ahead of time run exactly as their
//! source runs, under the same restrictions, and bytes this build did not
//! write, or that were damaged since, are refused before the engine reads them.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use xript_runtime::{
    create_runtime, create_runtime_from_value, CancellationToken, Callback, EntryErrorPolicy, HostBindings, HostFn,
    RuntimeMode, RuntimeOptions, XriptError, XriptRuntime,
};

const MANIFEST: &str = r#"{
    "xript": "0.10",
    "name": "compiled",
    "limits": { "timeout_ms": 500 },
    "bindings": {
        "add": { "description": "Adds two numbers." },
        "who": { "description": "Names the caller." },
        "slow": { "description": "Waits, then answers.", "async": true }
    }
}"#;

fn runtime(mode: RuntimeMode, options: RuntimeOptions) -> XriptRuntime {
    let mut bindings = HostBindings::new();
    bindings.add_function("add", |args: &[Value]| {
        Ok(json!(args.iter().filter_map(Value::as_f64).sum::<f64>()))
    });
    bindings.add_function_with_caller("who", |info, _| Ok(json!(info.mod_id)));
    bindings.add_async_function("slow", |args: &[Value]| {
        let value = args.first().cloned().unwrap_or(Value::Null);
        async move { Ok(value) }
    });
    create_runtime(MANIFEST, RuntimeOptions { host_bindings: bindings, mode, ..options }).unwrap()
}

fn sync() -> XriptRuntime {
    runtime(RuntimeMode::Sync, RuntimeOptions::default())
}

const SCRIPTS: &[&str] = &[
    "1 + 2",
    "'text'",
    "({ a: [1, 2, { b: null }], c: 'd' })",
    "add(1, 2, 3)",
    "var total = 0; for (var i = 0; i < 100; i++) total = add(total, i); total",
    "[1, 2, 3].map(function (n) { return n * n; })",
    "typeof eval",
    "who()",
    "xript.has('add')",
    "Object.isFrozen(hooks)",
    "(function () { try { null.x; } catch (e) { return e.name; } })()",
    "undefined",
];

fn outcome(result: xript_runtime::Result<xript_runtime::ExecutionResult>) -> String {
    match result {
        Ok(result) => format!("ok {}", result.value),
        Err(error) => format!("err {error}"),
    }
}

#[test]
fn a_compiled_script_answers_what_its_source_answers() {
    for mode in [RuntimeMode::Sync, RuntimeMode::Async] {
        let rt = runtime(mode, RuntimeOptions::default());
        for script in SCRIPTS {
            let compiled = rt.compile(script).unwrap();
            assert_eq!(
                outcome(rt.execute_compiled(&compiled)),
                outcome(rt.execute(script)),
                "{script} ({mode:?})"
            );
        }
    }
}

#[test]
fn a_compiled_script_throws_what_its_source_throws() {
    let rt = sync();
    for script in ["throw new Error('boom')", "missingName + 1", "add(1, 2).nope.deeper"] {
        let compiled = rt.compile(script).unwrap();
        let from_source = outcome(rt.execute(script));
        assert!(from_source.starts_with("err "), "{from_source}");
        assert_eq!(outcome(rt.execute_compiled(&compiled)), from_source, "{script}");
    }
}

#[test]
fn a_syntax_error_fails_at_compile_as_execute_fails_on_it() {
    let rt = sync();
    let compiled = rt.compile("var = 1").unwrap_err();
    let executed = rt.execute("var = 1").unwrap_err();
    assert!(matches!(compiled, XriptError::Script(_)), "{compiled:?}");
    assert_eq!(compiled.to_string(), executed.to_string());
}

#[test]
fn compiled_code_runs_in_the_runtime_that_runs_it() {
    let first = sync();
    let compiled = first.compile("globalThis.counter = (globalThis.counter || 0) + 1; counter").unwrap();
    let second = sync();
    assert_eq!(first.execute_compiled(&compiled).unwrap().value, json!(1));
    assert_eq!(first.execute_compiled(&compiled).unwrap().value, json!(2));
    assert_eq!(second.execute_compiled(&compiled).unwrap().value, json!(1));
}

#[test]
fn an_async_body_compiles_for_the_async_execute() {
    for mode in [RuntimeMode::Sync, RuntimeMode::Async] {
        let rt = runtime(mode, RuntimeOptions::default());
        let script = "var first = await slow(20); var second = await slow(22); return first + second;";
        let compiled = rt.compile_async(script).unwrap();
        let from_source = pollster::block_on(rt.execute_async(script)).unwrap().value;
        let from_compiled = pollster::block_on(rt.execute_compiled_async(&compiled)).unwrap().value;
        assert_eq!(from_compiled, from_source);
        assert_eq!(from_compiled.as_f64(), Some(42.0));
    }
}

#[test]
fn each_compile_runs_only_with_its_own_execute() {
    let rt = sync();
    let plain = rt.compile("1").unwrap();
    let body = rt.compile_async("return 1").unwrap();
    let refused = pollster::block_on(rt.execute_compiled_async(&plain)).unwrap_err();
    assert!(refused.to_string().contains("execute_compiled"), "{refused}");
    let refused = rt.execute_compiled(&body).unwrap_err();
    assert!(refused.to_string().contains("execute_compiled_async"), "{refused}");
}

fn refusal(rt: &XriptRuntime, bytes: &[u8]) -> String {
    match rt.execute_compiled(bytes) {
        Err(XriptError::CompiledScript { message }) => message,
        other => panic!("expected a refusal, got {other:?}"),
    }
}

/// Where the identity text starts and how long it is, read from the envelope:
/// 8 bytes of magic, a 4-byte format version, a kind byte, a 2-byte length.
fn identity_span(bytes: &[u8]) -> (usize, usize) {
    (15, u16::from_le_bytes([bytes[13], bytes[14]]) as usize)
}

#[test]
fn damaged_bytes_are_refused_before_the_engine_reads_them() {
    let rt = sync();
    let compiled = rt.compile("globalThis.ran = true; add(1, 2)").unwrap();

    let mut flipped = compiled.clone();
    let last = flipped.len() - 1;
    flipped[last] ^= 0x01;
    assert!(refusal(&rt, &flipped).contains("checksum"));

    let mut middle = compiled.clone();
    let at = middle.len() - 20;
    middle[at] = middle[at].wrapping_add(1);
    assert!(refusal(&rt, &middle).contains("checksum"));

    assert!(refusal(&rt, &compiled[..compiled.len() - 3]).contains("should be"));
    assert!(refusal(&rt, &compiled[..10]).contains("truncated"));
    assert!(refusal(&rt, b"").contains("not an xript compiled script"));
    assert!(refusal(&rt, b"function () {}").contains("not an xript compiled script"));

    let mut version = compiled.clone();
    version[8] = 99;
    assert!(refusal(&rt, &version).contains("format 99"));

    assert_eq!(rt.execute("typeof globalThis.ran").unwrap().value, json!("undefined"));
}

#[test]
fn another_builds_bytes_are_refused_by_name() {
    let rt = sync();
    let compiled = rt.compile("1").unwrap();
    let (start, length) = identity_span(&compiled);
    let identity = String::from_utf8(compiled[start..start + length].to_vec()).unwrap();
    assert!(identity.contains("xript-runtime"), "{identity}");
    assert!(identity.contains("QuickJS"), "{identity}");

    let other = identity.replace("xript-runtime ", "xript-runtime 9");
    let mut forged = compiled[..13].to_vec();
    forged.extend_from_slice(&(other.len() as u16).to_le_bytes());
    forged.extend_from_slice(other.as_bytes());
    forged.extend_from_slice(&compiled[start + length..]);
    let message = refusal(&rt, &forged);
    assert!(message.contains("different build"), "{message}");
    assert!(message.contains(&other), "{message}");

    let mut fingerprint = compiled.clone();
    fingerprint[start + length - 1] ^= 0x01;
    assert!(refusal(&rt, &fingerprint).contains("different build"));
}

#[test]
fn a_compiled_script_is_held_to_the_call_budget() {
    let rt = sync();
    let compiled = rt.compile("while (true) {}").unwrap();
    assert!(matches!(rt.execute_compiled(&compiled), Err(XriptError::ExecutionLimit { .. })));
    assert!(matches!(
        rt.execute_compiled_within(&compiled, Some(50)),
        Err(XriptError::ExecutionLimit { .. })
    ));
    assert_eq!(rt.execute_compiled(&rt.compile("1 + 1").unwrap()).unwrap().value, json!(2));
}

#[test]
fn a_compiled_script_honors_cancellation() {
    let token = CancellationToken::new();
    let rt = runtime(RuntimeMode::Sync, RuntimeOptions { cancellation: Some(token.clone()), ..Default::default() });
    let compiled = rt.compile("while (true) {}").unwrap();
    let canceller = std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(30));
        token.cancel();
    });
    assert!(matches!(rt.execute_compiled(&compiled), Err(XriptError::Cancelled)));
    canceller.join().unwrap();
}

#[test]
fn compiled_code_cannot_replace_a_sealed_global_or_reach_internals() {
    let rt = sync();
    let compiled = rt
        .compile(
            "(function () {
                var out = [];
                try { add = function () { return 'mine'; }; } catch (e) { out.push(e.name); }
                try { delete globalThis.add; } catch (e) { out.push(e.name); }
                out.push(add(1, 1));
                out.push(typeof internals, typeof globalThis.__xript_internals);
                try { Function('return 1'); out.push('reached'); } catch (e) { out.push(e.name); }
                return out;
            })()",
        )
        .unwrap();
    assert_eq!(
        rt.execute_compiled(&compiled).unwrap().value,
        json!([2, "undefined", "undefined", "TypeError"])
    );
}

const ESCAPES: &str = include_str!("../../../spec/escape-tests.json");

fn escape_probe() -> HostBindings {
    let mut members: HashMap<String, HostFn> = HashMap::new();
    members.insert("data".into(), Arc::new(|_args: &[Value]| Ok(json!({ "list": [1, { "k": "v" }] }))));
    members.insert("fail".into(), Arc::new(|_args: &[Value]| Err("host failure".to_string())));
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
fn every_constructor_chain_is_blocked_in_compiled_code() {
    let corpus: Value = serde_json::from_str(ESCAPES).unwrap();
    let template = corpus["template"].as_str().unwrap();
    let mut failures = Vec::new();
    for mode in [RuntimeMode::Sync, RuntimeMode::Async] {
        for entry in corpus["cases"].as_array().unwrap() {
            let name = entry["name"].as_str().unwrap();
            let script = template.replace("EXPR", entry["expr"].as_str().unwrap());
            let rt = create_runtime_from_value(
                corpus["manifest"].clone(),
                RuntimeOptions { host_bindings: escape_probe(), mode, ..Default::default() },
            )
            .unwrap();
            let compiled = rt.compile(&script).unwrap();
            match rt.execute_compiled(&compiled) {
                Ok(result) if result.value == json!("blocked") => {}
                Ok(result) => failures.push(format!("{name} ({mode:?}): {}", result.value)),
                Err(e) => failures.push(format!("{name} ({mode:?}): error {e}")),
            }
        }
    }
    assert!(failures.is_empty(), "{failures:#?}");
}

#[test]
fn a_mod_entry_is_never_read_as_bytecode() {
    let ran = Arc::new(Mutex::new(false));
    let seen = ran.clone();
    let mut bindings = HostBindings::new();
    bindings.add_function("mark", move |_: &[Value]| {
        *seen.lock().unwrap() = true;
        Ok(Value::Null)
    });
    let rt = create_runtime(
        r#"{ "xript": "0.10", "name": "host", "bindings": { "mark": { "description": "Records a run." } } }"#,
        RuntimeOptions { host_bindings: bindings, entry_errors: EntryErrorPolicy::Report, ..Default::default() },
    )
    .unwrap();
    let compiled = rt.compile("mark();").unwrap();
    let as_text = String::from_utf8_lossy(&compiled).into_owned();
    let mod_json = r#"{ "xript": "0.10", "name": "mod-a", "version": "1.0.0", "entry": "main.js" }"#;
    let instance = rt
        .load_mod(mod_json, HashMap::new(), &HashSet::new(), Some(&as_text))
        .unwrap();
    assert_eq!(instance.diagnostics.len(), 1, "{:?}", instance.diagnostics);
    assert!(!*ran.lock().unwrap());
}
