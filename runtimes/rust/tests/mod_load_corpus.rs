use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use serde_json::Value;
use xript_runtime::{
    create_runtime, looks_like_markup, Deprecation, EntryErrorPolicy, ExportRefPolicy, HardLimits,
    ModDiagnostic, ModManifest, RuntimeMode, RuntimeOptions, XriptError,
};

const CORPUS: &str = include_str!("../../../spec/mod-load-tests.json");

fn corpus() -> Value {
    serde_json::from_str(CORPUS).expect("corpus parses")
}

fn policy(case: &Value) -> EntryErrorPolicy {
    match case.get("entryErrors").and_then(Value::as_str) {
        Some("report") => EntryErrorPolicy::Report,
        _ => EntryErrorPolicy::Throw,
    }
}

fn export_refs(case: &Value) -> Option<ExportRefPolicy> {
    match case.get("exportRefs").and_then(Value::as_str) {
        Some("throw") => Some(ExportRefPolicy::Throw),
        Some("report") => Some(ExportRefPolicy::Report),
        _ => None,
    }
}

fn sources(case: &Value) -> HashMap<String, String> {
    case["sources"]
        .as_object()
        .map(|map| {
            map.iter()
                .map(|(k, v)| (k.clone(), v.as_str().unwrap_or_default().to_string()))
                .collect()
        })
        .unwrap_or_default()
}

fn capabilities(case: &Value) -> Vec<String> {
    case["capabilities"]
        .as_array()
        .map(|caps| caps.iter().filter_map(Value::as_str).map(String::from).collect())
        .unwrap_or_default()
}

fn field_of(diagnostic: &ModDiagnostic, key: &str) -> Value {
    let text = |value: &Option<String>| value.clone().map(Value::String).unwrap_or(Value::Null);
    match key {
        "code" => Value::String(diagnostic.code.as_str().to_string()),
        "severity" => Value::String(diagnostic.severity.as_str().to_string()),
        "script" => text(&diagnostic.script),
        "fragmentId" => text(&diagnostic.fragment_id),
        "field" => text(&diagnostic.field),
        "slot" => text(&diagnostic.slot),
        "export" => text(&diagnostic.export),
        "name" => text(&diagnostic.name),
        "lines" => Value::Array(diagnostic.lines.iter().map(|line| Value::from(*line as u64)).collect()),
        other => panic!("corpus names an unknown diagnostic field `{other}`"),
    }
}

fn error_matches(code: &str, error: &XriptError) -> bool {
    match code {
        "missing-entry-script" => matches!(error, XriptError::MissingEntryScript { .. }),
        "entry-failed" | "missing-export" => matches!(error, XriptError::ModEntry { .. }),
        "commonjs-detected" => matches!(error, XriptError::CommonJsDetected { .. }),
        "manifest-validation" => matches!(error, XriptError::ManifestValidation { .. }),
        other => panic!("corpus names an unknown error code `{other}`"),
    }
}

fn run_after(rt: &xript_runtime::XriptRuntime, case: &Value, name: &str, failures: &mut Vec<String>) {
    for step in case["after"].as_array().into_iter().flatten() {
        let compare = |label: &str, got: Result<Vec<Value>, XriptError>, failures: &mut Vec<String>| match got {
            Ok(values) if Value::Array(values.clone()) == step["expect"] => {}
            other => failures.push(format!("{name}: after {label} gave {other:?}, want {}", step["expect"])),
        };
        if let Some(hook) = step.get("fire").and_then(Value::as_str) {
            compare(hook, rt.fire_hook(hook, &[]), failures);
        } else if let Some(event) = step.get("emit").and_then(Value::as_str) {
            compare(event, rt.emit(event, &[]), failures);
        } else if let Some(code) = step.get("eval").and_then(Value::as_str) {
            match rt.execute(code) {
                Ok(result) if result.value == step["expect"] => {}
                other => failures.push(format!("{name}: after eval `{code}` gave {other:?}, want {}", step["expect"])),
            }
        } else if let Some(export) = step.get("invoke").and_then(Value::as_str) {
            if let Ok(value) = rt.invoke_export(export, &[]) {
                failures.push(format!("{name}: after invoking {export}, got {value}, want a failure"));
            }
        } else {
            panic!("corpus names an unknown after step `{step}`");
        }
    }
}

#[test]
fn mod_load_corpus() {
    run_corpus(RuntimeMode::Sync);
}

#[test]
fn mod_load_corpus_in_async_mode() {
    run_corpus(RuntimeMode::Async);
}

fn run_corpus(mode: RuntimeMode) {
    let corpus = corpus();
    let host = corpus["host"].to_string();
    let mut failures = Vec::new();

    for case in corpus["cases"].as_array().expect("cases") {
        let name = case["name"].as_str().unwrap_or_default();
        let seen: Arc<Mutex<Vec<ModDiagnostic>>> = Arc::default();
        let sink_seen = seen.clone();
        let granted = capabilities(case);
        let rt = create_runtime(
            &host,
            RuntimeOptions {
                capabilities: granted.clone(),
                entry_errors: policy(case),
                export_refs: export_refs(case),
                on_deprecation: Some(Arc::new(|_: &Deprecation| {})),
                mode,
                on_mod_diagnostic: Some(Arc::new(move |d: &ModDiagnostic| {
                    sink_seen.lock().unwrap().push(d.clone())
                })),
                ..Default::default()
            },
        )
        .expect("host loads");
        let mod_json = case["mod"].to_string();
        let mod_name = case["mod"]["name"].as_str().unwrap_or_default();
        let per_load: HashSet<String> = granted.into_iter().collect();
        if let Some(before) = case.get("before") {
            if let Err(error) = rt.load_mod(&before["mod"].to_string(), sources(before), &per_load, None) {
                failures.push(format!("{name}: the `before` mod should load, got {error:?}"));
                continue;
            }
            seen.lock().unwrap().clear();
        }
        let result = rt.load_mod(&mod_json, sources(case), &per_load, None);
        run_after(&rt, case, name, &mut failures);

        if let Some(code) = case.get("error").and_then(Value::as_str) {
            match result {
                Ok(_) => failures.push(format!("{name}: expected {code}, loaded")),
                Err(error) => {
                    if !error_matches(code, &error) {
                        failures.push(format!("{name}: expected {code}, got {error:?}"));
                    }
                    let message = error.to_string();
                    for needle in case["mentions"].as_array().into_iter().flatten() {
                        let needle = needle.as_str().unwrap_or_default();
                        if !message.contains(needle) {
                            failures.push(format!("{name}: `{message}` should mention `{needle}`"));
                        }
                    }
                }
            }
            continue;
        }

        let instance = match result {
            Ok(instance) => instance,
            Err(error) => {
                failures.push(format!("{name}: expected a load, got {error:?}"));
                continue;
            }
        };
        let expected = case["diagnostics"].as_array().expect("diagnostics");
        if instance.diagnostics.len() != expected.len() {
            failures.push(format!(
                "{name}: expected {} diagnostics, got {:?}",
                expected.len(),
                instance.diagnostics
            ));
            continue;
        }
        for (index, (want, got)) in expected.iter().zip(&instance.diagnostics).enumerate() {
            if got.mod_name != mod_name {
                failures.push(format!("{name}: diagnostic {index} names mod `{}`", got.mod_name));
            }
            for (key, value) in want.as_object().expect("diagnostic object") {
                let actual = field_of(got, key);
                if &actual != value {
                    failures.push(format!("{name}: diagnostic {index} `{key}` is {actual}, want {value}"));
                }
            }
        }
        if let Some(want) = case.get("exports") {
            let actual: Vec<Value> = instance.exports().iter().map(|e| Value::String(e.clone())).collect();
            if &Value::Array(actual.clone()) != want {
                failures.push(format!("{name}: exports are {actual:?}, want {want}"));
            }
        }
        if let Some(want) = case.get("data") {
            let actual = serde_json::to_value(&instance.data).expect("data serializes");
            if &actual != want {
                failures.push(format!("{name}: data is {actual}, want {want}"));
            }
        }
        if let Some(want) = case.get("fragments") {
            let actual: Vec<Value> = instance.fragments.iter().map(|f| Value::String(f.id.clone())).collect();
            if &Value::Array(actual.clone()) != want {
                failures.push(format!("{name}: fragments are {actual:?}, want {want}"));
            }
        }
        if *seen.lock().unwrap() != instance.diagnostics {
            failures.push(format!("{name}: the sink saw a different set than the instance carries"));
        }

        if let Some(check) = case.get("bindingField") {
            let fragment = instance
                .fragments
                .iter()
                .find(|f| f.id == check["fragmentId"].as_str().unwrap_or_default())
                .expect("fragment");
            let binding = fragment
                .declaration
                .bindings
                .as_ref()
                .and_then(|b| b.iter().find(|b| b.name == check["binding"].as_str().unwrap_or_default()))
                .expect("binding");
            let field = check["field"].as_str().unwrap_or_default();
            if binding.extensions.get(field) != Some(&check["value"]) {
                failures.push(format!("{name}: binding field `{field}` was not carried through"));
            }
        }
    }

    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

fn host() -> String {
    corpus()["host"].to_string()
}

#[test]
fn a_top_level_var_over_a_host_events_binding_gets_the_binding_refusal() {
    let manifest = r#"{
        "xript": "0.10", "name": "host",
        "bindings": { "events": { "description": "The host's own bus.", "members": { "on": { "description": "Subscribes." } } } }
    }"#;
    let mut host_bindings = xript_runtime::HostBindings::new();
    let mut members: HashMap<String, xript_runtime::HostFn> = HashMap::new();
    members.insert("on".into(), Arc::new(|_: &[Value]| Ok(Value::Null)));
    host_bindings.add_namespace("events", members);
    let rt = create_runtime(manifest, RuntimeOptions { host_events: true, host_bindings, ..Default::default() }).unwrap();
    let mod_json = r#"{ "xript": "0.10", "name": "mod-a", "version": "1.0.0", "entry": "main.js" }"#;
    let error = rt.load_mod(mod_json, HashMap::new(), &HashSet::new(), Some("var events = 3;")).unwrap_err();
    match error {
        XriptError::ModEntry { message, .. } => {
            assert!(message.contains("'events' is read-only: it is a host binding"), "{message}")
        }
        other => panic!("{other:?}"),
    }
}

#[test]
fn an_explicit_entry_source_stands_for_the_whole_entry() {
    let rt = create_runtime(&host(), RuntimeOptions::default()).unwrap();
    let mod_json = r#"{ "xript": "0.9", "name": "mod-a", "version": "1.0.0", "entry": "main.js" }"#;
    let instance = rt
        .load_mod(mod_json, HashMap::new(), &HashSet::new(), Some("var ok = 1;"))
        .unwrap();
    assert!(instance.diagnostics.is_empty());
}

#[test]
fn a_missing_script_stops_every_entry_script_from_running() {
    let rt = create_runtime(
        &host(),
        RuntimeOptions { entry_errors: EntryErrorPolicy::Report, ..Default::default() },
    )
    .unwrap();
    let mod_json = r#"{ "xript": "0.9", "name": "mod-a", "version": "1.0.0", "entry": ["a.js", "b.js"] }"#;
    let sources = HashMap::from([("a.js".to_string(), "globalThis.ranA = true;".to_string())]);
    rt.load_mod(mod_json, sources, &HashSet::new(), None).unwrap();
    assert_eq!(rt.execute("typeof globalThis.ranA").unwrap().value, "undefined");
}

#[test]
fn a_report_policy_mod_still_fills_its_slot() {
    let rt = create_runtime(
        &host(),
        RuntimeOptions { entry_errors: EntryErrorPolicy::Report, ..Default::default() },
    )
    .unwrap();
    let mod_json = r#"{
        "xript": "0.9", "name": "mod-a", "version": "1.0.0", "entry": "main.js",
        "fills": { "panel": [{ "format": "text/html", "source": "<p>still here</p>", "inline": true }] }
    }"#;
    let sources = HashMap::from([("main.js".to_string(), "throw new Error('boom');".to_string())]);
    let instance = rt.load_mod(mod_json, sources, &HashSet::new(), None).unwrap();
    assert_eq!(instance.diagnostics.len(), 1);
    assert_eq!(rt.resolve_slot("panel").len(), 1);
}

#[test]
fn a_panicking_sink_does_not_change_the_outcome() {
    let rt = create_runtime(
        &host(),
        RuntimeOptions {
            on_mod_diagnostic: Some(Arc::new(|_: &ModDiagnostic| panic!("sink broke"))),
            ..Default::default()
        },
    )
    .unwrap();
    let mod_json = r#"{
        "xript": "0.9", "name": "mod-a", "version": "1.0.0",
        "fills": { "panel": [{ "format": "text/html", "source": "<p>x</p>" }] }
    }"#;
    let instance = rt.load_mod(mod_json, HashMap::new(), &HashSet::new(), None).unwrap();
    assert_eq!(instance.diagnostics.len(), 1);
}

#[test]
fn a_throwing_module_entry_under_the_report_policy_is_a_diagnostic() {
    let rt = create_runtime(
        &host(),
        RuntimeOptions { entry_errors: EntryErrorPolicy::Report, ..Default::default() },
    )
    .unwrap();
    let mod_json = r#"{ "xript": "0.9", "name": "mod-a", "version": "1.0.0", "entry": { "script": "main.js", "format": "module" } }"#;
    let sources = HashMap::from([(
        "main.js".to_string(),
        "throw new Error('boom'); export function f() {}".to_string(),
    )]);
    let instance = rt.load_mod(mod_json, sources, &HashSet::new(), None).unwrap();
    assert_eq!(instance.diagnostics.len(), 1);
    assert_eq!(instance.diagnostics[0].code.as_str(), "entry-failed");
    assert!(instance.diagnostics[0].message.contains("boom"));
}

#[test]
fn a_module_entry_s_named_exports_are_its_exports_and_satisfy_its_fills() {
    for mode in [RuntimeMode::Sync, RuntimeMode::Async] {
        let rt = create_runtime(
            &host(),
            RuntimeOptions { export_refs: Some(ExportRefPolicy::Report), mode, ..Default::default() },
        )
        .unwrap();
        let mod_json = r#"{
            "xript": "0.9", "name": "mod-a", "version": "1.0.0",
            "entry": { "script": "main.js", "format": "module" },
            "fills": { "tick": [{ "handler": "onTick" }, { "handler": "onTock" }] }
        }"#;
        let sources = HashMap::from([(
            "main.js".to_string(),
            "export function onTick() {} export const value = 1;".to_string(),
        )]);
        let instance = rt.load_mod(mod_json, sources, &HashSet::new(), None).unwrap();
        assert_eq!(instance.exports(), ["onTick".to_string()]);
        let found: Vec<_> = instance
            .diagnostics
            .iter()
            .map(|d| (d.code.as_str(), d.export.clone()))
            .collect();
        assert_eq!(found, vec![("missing-export", Some("onTock".to_string()))]);
    }
}

#[test]
fn a_module_entry_is_not_scanned_for_duplicate_declarations() {
    let rt = create_runtime(&host(), RuntimeOptions::default()).unwrap();
    let mod_json = r#"{ "xript": "0.9", "name": "mod-a", "version": "1.0.0", "entry": { "script": "main.js", "format": "module" } }"#;
    let sources = HashMap::from([("main.js".to_string(), "export function f() {}".to_string())]);
    let instance = rt.load_mod(mod_json, sources, &HashSet::new(), None).unwrap();
    assert!(instance.diagnostics.is_empty());
}

#[test]
fn each_mod_keeps_its_own_exports() {
    let rt = create_runtime(&host(), RuntimeOptions::default()).unwrap();
    let load = |name: &str, export: &str| {
        let mod_json = format!(r#"{{ "xript": "0.9", "name": "{name}", "version": "1.0.0", "entry": "main.js" }}"#);
        let sources = HashMap::from([(
            "main.js".to_string(),
            format!("xript.exports.register('{export}', function () {{}});"),
        )]);
        rt.load_mod(&mod_json, sources, &HashSet::new(), None).unwrap()
    };
    assert_eq!(load("mod-a", "fromA").exports(), ["fromA".to_string()]);
    assert_eq!(load("mod-b", "fromB").exports(), ["fromB".to_string()]);
}

#[test]
fn an_entry_script_that_never_ends_is_held_to_the_timeout() {
    let rt = create_runtime(
        &host(),
        RuntimeOptions {
            hard_limits: Some(HardLimits { timeout_ms: Some(50), ..Default::default() }),
            ..Default::default()
        },
    )
    .unwrap();
    let mod_json = r#"{ "xript": "0.9", "name": "mod-a", "version": "1.0.0", "entry": "main.js" }"#;
    let sources = HashMap::from([("main.js".to_string(), "while (true) {}".to_string())]);
    let error = rt.load_mod(mod_json, sources, &HashSet::new(), None).unwrap_err();
    assert!(matches!(error, XriptError::ExecutionLimit { .. }), "got {error:?}");
}

#[test]
fn entries_that_never_end_are_held_to_the_timeout_in_async_mode() {
    let rt = create_runtime(
        &host(),
        RuntimeOptions {
            hard_limits: Some(HardLimits { timeout_ms: Some(50), ..Default::default() }),
            mode: RuntimeMode::Async,
            ..Default::default()
        },
    )
    .unwrap();
    let classic = r#"{ "xript": "0.9", "name": "mod-a", "version": "1.0.0", "entry": "main.js" }"#;
    let sources = HashMap::from([("main.js".to_string(), "while (true) {}".to_string())]);
    let error = rt.load_mod(classic, sources, &HashSet::new(), None).unwrap_err();
    assert!(matches!(error, XriptError::ExecutionLimit { .. }), "got {error:?}");

    let module = r#"{ "xript": "0.9", "name": "mod-b", "version": "1.0.0", "entry": { "script": "main.js", "format": "module" } }"#;
    let sources = HashMap::from([(
        "main.js".to_string(),
        "await new Promise(() => {}); export function f() {}".to_string(),
    )]);
    let error = rt.load_mod(module, sources, &HashSet::new(), None).unwrap_err();
    assert!(matches!(error, XriptError::ExecutionLimit { .. }), "got {error:?}");
}

#[test]
fn entry_rule_helpers_read_every_form() {
    let parse = |entry: &str| -> ModManifest {
        serde_json::from_str(&format!(
            r#"{{ "xript": "0.9", "name": "m", "version": "1.0.0", "entry": {entry} }}"#
        ))
        .unwrap()
    };
    assert_eq!(parse(r#""main.js""#).entry_scripts(), vec!["main.js"]);
    assert_eq!(parse(r#"["a.js", "b.js"]"#).entry_scripts(), vec!["a.js", "b.js"]);
    assert_eq!(parse(r#"{ "script": "m.js", "format": "module" }"#).entry_scripts(), vec!["m.js"]);
    assert_eq!(parse(r#""main.js""#).entry_format(), "script");
    assert_eq!(parse(r#"{ "script": "m.js", "format": "module" }"#).entry_format(), "module");
    assert!(parse(r#""main.js""#).entry_exports().is_empty());
    let exports = parse(r#"{ "script": "m.js", "exports": { "go": { "capability": "x" } } }"#).entry_exports();
    assert_eq!(exports["go"].capability.as_deref(), Some("x"));
}

#[test]
fn looks_like_markup_separates_content_from_file_names() {
    assert!(looks_like_markup("<p>x</p>"));
    assert!(looks_like_markup("  [\"p\", {}]"));
    assert!(!looks_like_markup("panel.html"));
    assert!(!looks_like_markup("[not json"));
}
