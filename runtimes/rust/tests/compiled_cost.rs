//! What compiling a large script once saves on every later run. Ignored by
//! default; run it in release:
//!
//! ```sh
//! cargo test --release --test compiled_cost -- --ignored --nocapture
//! ```

use std::time::{Duration, Instant};

use xript_runtime::{create_runtime, RuntimeOptions, XriptRuntime};

/// A bundle-shaped script of roughly `bytes` bytes: many small modules of
/// functions and object literals, defined and registered but barely run.
fn bundle(bytes: usize) -> String {
    let mut out = String::from("var registry = {};\n");
    let mut index = 0;
    while out.len() < bytes {
        out.push_str(&format!(
            "registry['module{index}'] = (function () {{
    var table = {{ alpha: {index}, beta: 'value{index}', gamma: [1, 2, 3, {index}], delta: {{ nested: true, depth: {index} }} }};
    function compute{index}(input, scale) {{
        var total = 0;
        for (var i = 0; i < input.length; i++) {{
            total += typeof input[i] === 'number' ? input[i] * scale : String(input[i]).length;
        }}
        return total + table.alpha;
    }}
    function describe{index}(item) {{
        if (item === null || item === undefined) return 'none';
        return Object.keys(item).map(function (key) {{ return key + '=' + item[key]; }}).join(', ');
    }}
    return {{ compute: compute{index}, describe: describe{index}, table: table }};
}})();\n"
        ));
        index += 1;
    }
    out.push_str("Object.keys(registry).length");
    out
}

fn runtime() -> XriptRuntime {
    create_runtime(
        r#"{ "xript": "0.10", "name": "compiled-cost", "limits": { "timeout_ms": 600000, "memory_mb": 1024 } }"#,
        RuntimeOptions::default(),
    )
    .unwrap()
}

fn best(rounds: usize, mut run: impl FnMut() -> Duration) -> f64 {
    (0..rounds).map(|_| run()).min().unwrap().as_secs_f64() * 1000.0
}

#[test]
#[ignore]
fn compiled_cost() {
    for megabytes in [1usize, 6] {
        let script = bundle(megabytes * 1024 * 1024);
        let compiled = runtime().compile(&script).unwrap();
        assert_eq!(
            runtime().execute_compiled(&compiled).unwrap().value,
            runtime().execute(&script).unwrap().value
        );

        let source = best(5, || {
            let rt = runtime();
            let started = Instant::now();
            rt.execute(&script).unwrap();
            started.elapsed()
        });
        let compile = best(5, || {
            let rt = runtime();
            let started = Instant::now();
            rt.compile(&script).unwrap();
            started.elapsed()
        });
        let from_bytecode = best(5, || {
            let rt = runtime();
            let started = Instant::now();
            rt.execute_compiled(&compiled).unwrap();
            started.elapsed()
        });
        eprintln!(
            "{:>5.2} MB script ({:>5.2} MB compiled): execute {source:>8.2} ms   compile {compile:>8.2} ms   execute_compiled {from_bytecode:>8.2} ms",
            script.len() as f64 / 1048576.0,
            compiled.len() as f64 / 1048576.0,
        );
    }
}
