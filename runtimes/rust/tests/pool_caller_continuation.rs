//! A host emit through a pool's shared bus runs each handler's jobs before the
//! next handler, as the mod that owns the handler, on whichever worker holds it.

#![cfg(feature = "threads")]

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use xript_runtime::{HostBindings, HostCallInfo, PoolConfig, RuntimeMode, RuntimeOptions, WorkerId, XriptPool};

const HOST: &str = r#"{
    "xript": "0.10",
    "name": "pool-continuation-host",
    "bindings": { "who": { "description": "Records which mod called it.", "params": [{ "name": "tag", "type": "string" }] } },
    "events": [
        { "id": "tick", "description": "The host ticked." },
        { "id": "relay", "description": "Fired by one mod for the others.", "emit": "mods" }
    ]
}"#;

const MOD_SOURCE: &str = r#"
xript.exports.register('listen', function (tag) {
    events.on('tick', async function () { who(tag + '1'); await null; who(tag + '2'); });
    events.on('tick', function () { Promise.resolve().then(function () { who(tag + '-then'); }); throw new Error('handler threw'); });
    return true;
});
"#;

fn pool(log: Arc<Mutex<Vec<String>>>) -> XriptPool {
    let config = PoolConfig { workers: 2, interactive: 1, ..PoolConfig::default() };
    let (pool, ready) = XriptPool::spawn(
        HOST.to_string(),
        move |_| {
            let log = log.clone();
            let mut host_bindings = HostBindings::new();
            host_bindings.add_function_with_caller("who", move |info: &HostCallInfo, args: &[Value]| {
                let tag = args.first().and_then(Value::as_str).unwrap_or_default();
                log.lock().unwrap().push(format!("{tag}={}", info.mod_id.clone().unwrap_or_else(|| "null".into())));
                Ok(Value::Null)
            });
            RuntimeOptions { host_bindings, mode: RuntimeMode::Async, ..RuntimeOptions::default() }
        },
        config,
    );
    ready.wait().unwrap();
    pool
}

fn load(pool: &XriptPool, name: &str, worker: usize) {
    load_source(pool, name, worker, MOD_SOURCE);
}

fn load_source(pool: &XriptPool, name: &str, worker: usize, source: &str) {
    let manifest = json!({
        "xript": "0.10", "name": name, "version": "1.0.0",
        "entry": { "script": "mod.js", "exports": { "listen": { "description": "listen" }, "go": { "description": "go" } } }
    });
    pool.load_mod_on(
        WorkerId::Worker(worker),
        &manifest.to_string(),
        HashMap::from([("mod.js".to_string(), source.to_string())]),
        &HashSet::new(),
        None,
    )
    .wait()
    .unwrap();
}

#[test]
fn a_fire_a_mod_starts_on_the_shared_bus_never_credits_a_handlers_jobs_to_it() {
    let log: Arc<Mutex<Vec<String>>> = Arc::default();
    let pool = pool(log.clone());
    load_source(
        &pool,
        "alpha",
        0,
        "xript.exports.register('go', function () { events.emit('relay'); who('emitted'); return 1; });",
    );
    let listener = "events.on('relay', async function () { who(TAG + '1'); await null; who(TAG + '2'); });";
    load_source(&pool, "beta", 0, &listener.replace("TAG", "'b'"));
    load_source(&pool, "gamma", 1, &listener.replace("TAG", "'g'"));
    log.lock().unwrap().clear();
    pool.invoke_export("alpha", "go", &[]).wait().unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while log.lock().unwrap().len() < 5 && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    let mut seen = log.lock().unwrap().clone();
    seen.sort();
    assert_eq!(seen, vec!["b1=beta", "b2=null", "emitted=alpha", "g1=gamma", "g2=gamma"]);
}

#[test]
fn a_host_emit_runs_each_handlers_jobs_as_its_owner_across_workers() {
    let log: Arc<Mutex<Vec<String>>> = Arc::default();
    let pool = pool(log.clone());
    load(&pool, "mod-a", 0);
    load(&pool, "mod-b", 1);
    pool.invoke_export("mod-a", "listen", &[json!("a")]).wait().unwrap();
    pool.invoke_export("mod-b", "listen", &[json!("b")]).wait().unwrap();
    log.lock().unwrap().clear();
    pool.emit("tick", &[]).wait().unwrap();
    assert_eq!(
        *log.lock().unwrap(),
        vec!["a1=mod-a", "a2=mod-a", "a-then=mod-a", "b1=mod-b", "b2=mod-b", "b-then=mod-b"]
    );
}
