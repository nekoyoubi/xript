//! What building a runtime costs, for three manifest shapes in both modes, from
//! manifest text and from a manifest parsed once and shared. Ignored by
//! default; run it in release:
//!
//! ```sh
//! cargo test --release --test startup_cost -- --ignored --nocapture
//! ```

use std::collections::HashMap;
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use xript_runtime::{
    create_async_runtime, create_runtime, ConsoleHandler, HostBindings, HostNamespaceMember, Manifest, RuntimeMode,
    RuntimeOptions, XriptRuntime,
};

const BARE: &str = r#"{ "xript": "0.10", "name": "probe" }"#;

fn description(words: usize) -> String {
    let mut text = String::from("Reads or changes one part of the host's state.");
    for i in 0..words {
        text.push_str(&format!(" detail{i}"));
    }
    text
}

/// `outer` top-level namespaces, each holding `inner` namespaces of `leaves`
/// functions, every level described with roughly `words` extra words.
fn nested_manifest(outer: usize, inner: usize, leaves: usize, words: usize, params: bool) -> String {
    let mut bindings = serde_json::Map::new();
    for o in 0..outer {
        let mut middle = serde_json::Map::new();
        for i in 0..inner {
            let mut members = serde_json::Map::new();
            for l in 0..leaves {
                let leaf = if params {
                    json!({
                        "description": description(words),
                        "params": [
                            { "name": "target", "type": "string", "description": description(words / 2) },
                            { "name": "amount", "type": "number", "description": description(words / 2) }
                        ],
                        "returns": "number"
                    })
                } else {
                    json!({ "description": description(words) })
                };
                members.insert(format!("call{l}"), leaf);
            }
            middle.insert(format!("part{i}"), json!({ "description": description(words), "members": members }));
        }
        bindings.insert(format!("area{o}"), json!({ "description": description(words), "members": middle }));
    }
    serde_json::to_string(&json!({ "xript": "0.10", "name": "probe", "bindings": bindings })).unwrap()
}

fn nested_bindings(outer: usize, inner: usize, leaves: usize) -> HostBindings {
    let mut bindings = HostBindings::new();
    for o in 0..outer {
        let mut middle: HashMap<String, HostNamespaceMember> = HashMap::new();
        for i in 0..inner {
            let mut members: HashMap<String, HostNamespaceMember> = HashMap::new();
            for l in 0..leaves {
                members.insert(
                    format!("call{l}"),
                    HostNamespaceMember::Function(Arc::new(move |args: &[Value]| {
                        Ok(json!(args.get(1).and_then(Value::as_f64).unwrap_or(0.0) + l as f64))
                    })),
                );
            }
            middle.insert(format!("part{i}"), HostNamespaceMember::Namespace(members));
        }
        bindings.add_nested_namespace(format!("area{o}"), middle);
    }
    bindings
}

fn options(bindings: HostBindings, mode: RuntimeMode) -> RuntimeOptions {
    RuntimeOptions {
        host_bindings: bindings,
        strict_bindings: true,
        value_fidelity: true,
        console: ConsoleHandler::default(),
        mode,
        ..Default::default()
    }
}

struct Shape {
    label: &'static str,
    manifest: String,
    bindings: Box<dyn Fn() -> HostBindings>,
    rounds: usize,
}

/// How a runtime is built from a shape.
#[derive(Clone, Copy)]
enum Source {
    /// `create_runtime` / `create_async_runtime` from the manifest text.
    Text,
    /// `XriptRuntime::with_shared` over a manifest parsed once.
    Shared,
}

fn build(shape: &Shape, parsed: &Arc<Manifest>, source: Source, options: RuntimeOptions) -> XriptRuntime {
    match (source, options.mode) {
        (Source::Text, RuntimeMode::Sync) => create_runtime(&shape.manifest, options),
        (Source::Text, RuntimeMode::Async) => create_async_runtime(&shape.manifest, options),
        (Source::Shared, _) => XriptRuntime::with_shared(parsed.clone(), Arc::new(RwLock::new(Vec::new())), options),
    }
    .expect("runtime builds")
}

/// The fastest and the median creation time, host binding construction
/// excluded. The minimum is the steadier figure on a busy machine, since
/// interference only ever adds time.
fn measure(shape: &Shape, source: Source, mode: RuntimeMode) -> (f64, f64) {
    let parsed: Arc<Manifest> = Arc::new(serde_json::from_str(&shape.manifest).unwrap());
    drop(build(shape, &parsed, source, options((shape.bindings)(), mode)));
    let mut samples: Vec<Duration> = (0..shape.rounds)
        .map(|_| {
            let options = options((shape.bindings)(), mode);
            let started = Instant::now();
            let runtime = build(shape, &parsed, source, options);
            let elapsed = started.elapsed();
            drop(runtime);
            elapsed
        })
        .collect();
    samples.sort();
    let ms = |d: Duration| d.as_secs_f64() * 1000.0;
    (ms(samples[0]), ms(samples[samples.len() / 2]))
}

fn shapes() -> Vec<Shape> {
    vec![
        Shape { label: "bare manifest", manifest: BARE.to_string(), bindings: Box::new(HostBindings::new), rounds: 200 },
        Shape {
            label: "3,000 nested bindings",
            manifest: nested_manifest(10, 15, 20, 1, false),
            bindings: Box::new(|| nested_bindings(10, 15, 20)),
            rounds: 30,
        },
        Shape {
            label: "3,200 nested bindings, documented",
            manifest: nested_manifest(8, 20, 20, 14, true),
            bindings: Box::new(|| nested_bindings(8, 20, 20)),
            rounds: 20,
        },
    ]
}

#[test]
#[ignore]
fn startup_cost() {
    eprintln!("{:<52} {:>7}   {:>21}   {:>21}", "", "", "sync min / median", "async min / median");
    for shape in shapes() {
        let kb = shape.manifest.len() / 1024;
        for (source, how) in [(Source::Text, "from text"), (Source::Shared, "shared manifest")] {
            let (sync_min, sync_median) = measure(&shape, source, RuntimeMode::Sync);
            let (async_min, async_median) = measure(&shape, source, RuntimeMode::Async);
            eprintln!(
                "{:<52} {kb:>4} KB   {sync_min:>8.3} / {sync_median:>8.3} ms   {async_min:>8.3} / {async_median:>8.3} ms",
                format!("{}, {how}", shape.label),
            );
        }
    }
}

#[test]
fn every_nested_binding_answers() {
    let runtime = create_runtime(
        &nested_manifest(2, 3, 4, 1, true),
        options(nested_bindings(2, 3, 4), RuntimeMode::Sync),
    )
    .expect("runtime builds");
    let value = runtime.execute("area1.part2.call3('x', 10) + area0.part0.call0('y', 1)").unwrap().value;
    assert_eq!(value.as_f64(), Some(14.0));
}
