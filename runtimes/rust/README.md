# xript-runtime

Native Rust runtime for [xript](https://github.com/nekoyoubi/xript): sandboxed JavaScript execution via QuickJS (rquickjs).

[![Crates.io](https://img.shields.io/crates/v/xript-runtime)](https://crates.io/crates/xript-runtime)

## Install

```toml
[dependencies]
xript-runtime = "0.8"
```

## Usage

```rust
use xript_runtime::{create_runtime, RuntimeOptions, HostBindings, ConsoleHandler};

let manifest = r#"{
    "xript": "0.8",
    "name": "my-app",
    "bindings": {
        "greet": {
            "description": "Returns a greeting.",
            "params": [{ "name": "name", "type": "string" }]
        }
    }
}"#;

let mut bindings = HostBindings::new();
bindings.add_function("greet", |args: &[serde_json::Value]| {
    let name = args.first().and_then(|v| v.as_str()).unwrap_or("World");
    Ok(serde_json::json!(format!("Hello, {}!", name)))
});

let runtime = create_runtime(manifest, RuntimeOptions {
    host_bindings: bindings,
    capabilities: vec![],
    console: ConsoleHandler::default(),
    ..Default::default()
})?;

let result = runtime.execute("greet(\"World\")")?;
// result.value == "Hello, World!"
// result.duration_ms == 0.1 (approx)
```

## What it does

- Runs user-provided JavaScript inside a native QuickJS sandbox (via rquickjs)
- Only functions declared in the manifest are available to scripts; everything else is blocked
- Supports capability-gated bindings, namespace bindings (sync and async), hooks, and resource limits
- Async namespaces via a `namespace_builder` combinator, `add_mixed_namespace` for property values alongside callable functions, and recursion into nested namespace members
- `XriptHandle`, a `Send`+`Sync` wrapper for driving a runtime across threads, whose every verb returns a `Pending<T>` rather than blocking the caller
- No `eval`, no `Function`, no access to the host environment

### v0.5.0

- `data:` URI subtype gate: `sanitize_html` now keeps only `data:image/{png,jpeg,gif,svg+xml}` and strips the rest, closing a `data:text/html` XSS hole that any embedding host inherited
- cooperative cancellation via a `CancellationToken` on `RuntimeOptions`; it interrupts in-flight execution at the next check point and surfaces a distinct cancellation error (not a timeout), with rquickjs interrupting mid-run
- opt-in capability audit channel: a hook reporting every allowed host-binding invocation as `{ binding, capability, at }`
- console severity: `ConsoleHandler` gained a severity enum (log/info/warn/error/debug) plus a trace channel
- console never throws: each call reaches the handler as one line, a string as itself, an `Error` as `name: message`, anything else as compact data (`{"a":1}`, `[1,2]`, `[Circular]` for a cycle), and an argument that cannot be read as `[unreadable: ...]`
- sandbox hard caps: host ceilings on memory, CPU time, and stack depth. The engine's stack budget is measured at every entry from what the calling thread has left, less a 256 KiB margin for host code that runs after the engine gives up, and capped by `max_stack_depth` when the manifest or host sets one; a nested entry (a binding reaching back into script) never gets more than its outer entry had left. A big thread recurses deep (about 2200 levels of plain recursion on an 8 MiB thread in a release build) and runaway recursion or a deep `JSON.stringify` throws a catchable error even on a 1 MiB thread
- manifest `extends` with deep-merge so a manifest can inherit and override host bindings; mod manifests gained an optional `family` field for grouping
- host-invoke exports: mods declare named exports the host calls by name and whose return value it honors
- ES module mods via `entry.format: "module"`, which evaluates the entry as a real ES module; top-level named exports auto-register as host-invokable, and external imports stay denied
- provider-role resolution: mods declare `contributions.provides` and the host calls `resolve_role(role)` (first-installed-wins, settings-overridable) to bind a logical role to a concrete export
- slot runtime resolver: ordering by priority, single/multiple cardinality, and capability enforcement on contributions
- DAP-shaped debug protocol: set/clear breakpoints by source position, pause/resume/step in/over/out, and inspect scopes, locals, and stack frames (rquickjs 0.10 exposes no per-line hook, so fidelity is documented)
- fixed async workflows swallowing uncaught throws; a rejected top-level promise now surfaces the real rejection instead of reading as a successful `undefined`

## API

### `create_runtime(manifest_json, options) -> Result<XriptRuntime>`

Creates a sandboxed runtime from a JSON manifest string and options.

### `create_runtime_from_file(path, options) -> Result<XriptRuntime>`

Reads a manifest JSON file from disk and creates a runtime.

### `create_runtime_from_value(manifest, options) -> Result<XriptRuntime>`

Creates a runtime from a `serde_json::Value` manifest.

### `runtime.execute(code) -> Result<ExecutionResult>`

Executes JavaScript code in the sandbox. Returns `ExecutionResult { value, duration_ms }`.

### `runtime.manifest() -> &Manifest`

Returns a reference to the parsed manifest.

### `XriptHandle` — driving a runtime without blocking the caller

One runtime owns one interpreter on one thread. `XriptHandle` owns that thread, takes commands from anywhere, and returns a `Pending<T>` immediately.

```rust
#[tauri::command]
async fn run_mod(state: State<'_, XriptHandle>, src: String) -> Result<Value, String> {
    state.execute(&src).await.map(|r| r.value).map_err(|e| e.to_string())
}
```

A `Pending<T>` can be consumed four ways, and only the last one blocks:

```rust
handle.execute(src).await?;                     // Future — any executor, or none
if let Some(r) = pending.try_take() { .. }      // immediate-mode loop, once per frame
handle.execute(src).on_complete(|r| { .. });    // callback host
handle.execute(src).wait()?;                    // explicit opt-in to blocking
handle.blocking().execute(src)?;                // the same, handle-wide
```

Three behaviors to know:

- **Dropping a `Pending` cancels its call.** `let _ = handle.execute(..);` compiles and cancels; bind the result or call `.detach()`. Cancellation is per-call and non-sticky — it never poisons the runtime for the next call.
- **Slot and role resolution and every manifest read answer on the calling thread.** `resolve_slot`, `resolve_slot_single`, `resolve_role`, `resolve_role_all`, `manifest` and `manifest_name` read shared state behind an `RwLock` instead of queueing behind whatever the runtime is executing.
- **Dropping a handle detaches its thread rather than joining it.** `join()` is the explicit opt-in; `shutdown()` drains the queue and stops; `kill()` sheds the queue and cancels the in-flight call.

`XriptHandle::spawn` returns before construction finishes, for a host that cannot block even that long; commands sent in the meantime are queued.

**What cancellation and timeouts actually bound.** QuickJS's interrupt handler only fires while bytecode is executing. A call sitting inside a blocking host binding observes no cancellation, no timeout, and no drop-cancel until that binding returns. That includes an async binding on a sync-mode runtime, which is driven to completion in line. `Pending::wait_timeout` bounds *the caller's wait*, never the call: `Err(XriptError::Timeout { still_running: true })` means "stopped waiting," not "it stopped." A host binding that may block is the host's own responsibility to bound. In [async mode](#async-mode-yielding-host-bindings), a call awaiting an async binding is parked rather than blocked, and the timeout, cancellation and drop-cancel all reach it.

### `XriptPool` — many runtimes, two lanes, one home per mod

A pool is a router over N handles, not a new concurrency primitive. Every worker is a whole `XriptHandle` with its own interpreter on its own thread, so everything above holds inside the pool, and `pool.on(id)` drops back to a single handle whenever the host knows better than the router.

```rust
let (pool, ready) = XriptPool::spawn(manifest_json, |_worker| build_options(), PoolConfig::default());
ready.await?;

let placed = pool.load_mod(mod_json, sources, &granted, Some(entry)).await?;   // one home worker
pool.invoke_export(&placed.mod_id, "crunch", &[]).await?;                       // always its home
pool.fire_hook("onTick", &[]).await?;                                          // fanned out, merged in order
```

Workers are built from a **factory** rather than one `RuntimeOptions`, both because the options types are deliberately not `Clone` and because per-worker construction is what keeps each worker's library registry its own — sharing one would let one worker's open load phase authorize another worker's concurrent dynamic `import(..)`.

Three rules carry the design:

- **A mod lives on exactly one runtime.** Its exports, hook handlers, event handlers and module-scope state all reside on its home worker, and every call into it is dispatched there. That is what makes a handler run exactly once, as it does on a single runtime; loading a mod onto every worker would fan `emit`/`fire_hook` to N copies and perform every side effect N times. The cost is that one mod gets no parallelism from the pool — parallelism across *different* mods does. Pool-wide handler order is `(mod.load_seq, intra-mod registration index)`, which reproduces single-runtime order exactly, and the merge is deterministic regardless of which worker replies first. `HookDispatch::Sequential` additionally restores cross-worker happens-before, at the cost of the parallelism.
- **Host bindings are called from N threads.** A binding registered with a pool **must be reentrant and thread-safe**. xript does not and cannot serialize calls into host code: the pool never holds a binding it could wrap, and a per-binding lock would let a long-lane call block an interactive-lane one — the exact inversion the pool exists to prevent. This is a documented contract, not a mechanism.
- **A wedged worker is detected, quarantined, and reported — never reclaimed.** Detection requires **both** an in-flight call past its threshold **and** a stalled heartbeat, where the heartbeat is bumped by the interrupt handler and therefore advances only while bytecode runs. A script legitimately grinding for a minute keeps ticking and is never marked wedged; only a thread parked inside host code stalls it. Once marked, the worker leaves routing, its queued calls are answered `WorkerWedged` by the pool itself, and `stats().wedged` names the binding. `retire_worker` abandons the thread — a thread blocked in host code cannot be safely killed and its runtime's memory cannot be reclaimed, so `PoolShutdownReport` reports what was abandoned and estimates the bytes that are not coming back.

An event a mod emits reaches handlers on other workers through the pool's shared bus. Payloads and results crossing between workers keep everything a same-worker delivery carries except identity: BigInt, cycles, `undefined`/`NaN`/`-0`/the infinities, lone surrogates, symbols at any depth, key order, and values up to `MAX_DEPTH` levels deep, whatever `value_fidelity` is set to. A function cannot be called from another worker and arrives as `undefined`; a symbol arrives as a fresh one with the same description.

`Route::Dedicated` is **execute-only**: a dedicated runtime has no mods loaded, so it cannot serve an export, a hook, or an event. The default `IntentRouter` clamps such a call to the mod's home and records it; a custom `PoolRouter` that asks for it explicitly gets `XriptError::RouteUnsupported`.

Routing reads declared `execution` intent from the manifest — `duration` (`instant`/`brief`/`long`/`unbounded`) and `affinity` (`any`/`pinned`/`isolated`). Both are advisory: nothing is enforced, no capability is consulted, and enforcement lives in `limits`. Where intent pays off most is **placement**: a mod that declares a `long` export never homes on the interactive lane.

### Async mode: yielding host bindings

By default (`RuntimeMode::Sync`) an async host binding does **not** yield: the runtime drives its future with `pollster::block_on` on the interpreter thread and hands the script an already-settled promise. `await` never suspends, and one slow binding holds the interpreter for every other call.

`RuntimeMode::Async` is the opt-in alternative, parallel to the JS runtime's `initXriptAsync`. It runs on rquickjs's `AsyncRuntime`; an async binding returns a genuinely pending promise, its host future runs on the runtime's own executor, and a script awaiting it yields so other calls on the same runtime proceed.

```rust
use xript_runtime::{create_async_runtime, RuntimeOptions};

let rt = create_async_runtime(manifest, RuntimeOptions { host_bindings, ..Default::default() })?;
let (slow, quick) = futures::join!(
    rt.execute_async("return await fetchData('users');"),
    rt.execute_async("return 40 + 2;"),   // finishes while the first call awaits
);
```

`execute_async` and `execute_within_async` take their source as the body of an async function, as `executeAsync` does in the JavaScript runtimes: `return` gives the result, `await` works at the top level, and a script that ends on a bare expression statement resolves to `undefined`. `execute` takes a script and returns its completion value, awaiting it when it is a promise.

Every call has an `*_async` twin: `execute_async`, `execute_within_async`, `load_mod_async`, `invoke_export_async`, `invoke_mod_export_async`, `invoke_mod_export_within_async`, `invoke_command_async`, `fire_hook_async`, `fire_hook_tagged_async`, `fire_hook_phase_async`, `fire_hook_phase_tagged_async`, `emit_async`, `emit_tagged_async`, `fire_fragment_hook_async`, plus `idle()` to settle work a script started without awaiting. The plain methods keep working and drive one call to completion on the calling thread. On a sync-mode runtime the `*_async` methods complete on first poll.

`XriptHandle` and `XriptPool` built from async-mode options run calls concurrently on their runtime thread. A call is started, and polled once, in queue order, so everything it does before its first `await` happens in send order; after that, whichever host future settles first continues first. `load_mod` stays a barrier. `in_flight()` reports the oldest parked call and `in_flight_all()` every one, `kill()` cancels them all, and `shutdown()` waits for them. The pool's wedge detector does not count a call parked on an async binding as wedged: a yielding worker is wedged only when its thread is inside a sync binding.

What holds and what differs in async mode:

- **Limits**: `timeout_ms` bounds the whole call, time spent awaiting included. Memory and stack limits are unchanged.
- **Cancellation**: the runtime's `CancellationToken`, a handle's per-call token, and dropping an in-flight future all reach a parked call within a few milliseconds. A dropped call is driven to its cancellation point rather than torn down, so its JS values are released under the runtime lock.
- **Capabilities, hooks, events, fragments, exports, commands, slots and roles** behave as in sync mode. Exports and command handlers that return promises are awaited; hook and event handler results are collected unawaited, matching the JS runtime.
- **Executor-agnostic host futures**: futures are polled by whichever thread drives the call. A future that needs a particular reactor (a `tokio` timer, for example) must be driven from inside that executor.
- **Interleaved budgets**: promise jobs belonging to one call can run while another call is being polled, and are charged to that call for that slice. Every budget stays bounded; per-call attribution across interleaved calls is approximate.
- **Sync bindings and debugging** still hold the thread: a sync binding runs in line, and a paused debug session blocks the interpreter as it does in sync mode.

### Calling back in from a binding

A host binding can call the runtime that is running it, in either mode: reach the runtime through something like an `Arc<OnceLock<XriptRuntime>>` and call `execute`, `invoke_export`, `invoke_mod_export`, `fire_hook`, `emit`, or any `*_async` twin. The inner call runs in place on the context the outer call already holds, to completion, before the binding continues; its result or error comes back to the binding, its budget nests inside the outer call's, and caller identity follows it. A `*_async` twin called this way finishes on its first poll, so `pollster::block_on` inside a sync binding is fine, and an async binding the inner call awaits settles in place. The same holds from a console handler or any other host code the runtime calls. `spec/reentrancy-tests.json` pins it.

Retained callbacks are synchronous: `RetainedCallback::call` refuses a callback that returns a promise. `RetainedCallback::call_async` accepts one, driving the runtime's jobs until the promise settles:

```rust
// script: keep(async function (id) { const row = await db.load(id); return row.name; })
let name = retained.call_async(&[json!(7)]).await?;
```

Between script calls it runs on a fresh budget, and on an async-mode runtime it yields while the promise waits on an async binding. Called nested (from inside a binding of the same runtime, or from another callback) it runs in place on the calling script's budget and is ready on its first poll. A rejection fails with `CallbackError::Threw` carrying its message, and a budget stop with `CallbackError::Limit`.

### Compiled scripts

`compile(code)` turns a script into bytecode without running it; `execute_compiled(&bytes)` runs it as `execute` runs the source, minus the parse, which dominates the cost of a large bundled script. `compile_async` and `execute_compiled_async` are the twins for `execute_async`.

```rust
let compiled = rt.compile(&bundle)?;          // a syntax error fails here
std::fs::write(&cache, &compiled)?;
let result = rt.execute_compiled(&std::fs::read(&cache)?)?;
```

Compiled code runs under exactly what source runs under: locked function constructors, sealed globals, `timeout_ms`, cancellation, caller identity. The bytes are for a host caching its own scripts. QuickJS does not validate bytecode, and malformed bytecode can corrupt memory, so the bytes carry an envelope naming the build that wrote them (`xript-runtime` version, QuickJS version, target, and a fingerprint of the engine's bytecode format) and a checksum of the payload; anything that does not match this build, fails its checksum, or was compiled for the other execute call is refused with `XriptError::CompiledScript` before the engine sees it. That catches a stale cache or a damaged file, not a forged one: never run bytecode that came from a mod, a user, or a download. Mods always load from source. This is specific to the Rust runtime.

### Building many runtimes from one manifest

`create_runtime` parses and deserializes the manifest on every call, which for a large manifest is most of the construction cost. A host building many runtimes from one manifest can parse it once and share it: `XriptRuntime::with_shared(Arc<Manifest>, loaded_mods, options)`. Run `tests/startup_cost.rs` (`cargo test --release --test startup_cost -- --ignored --nocapture`) to see both paths for a few manifest shapes.

### Mod fills and grants

`load_mod` sorts each of a mod's `fills` by its target slot: a role, hook or command slot takes that kind of fill, a fill carrying a string `format` and a string `source` is a fragment, and anything else is a data fill. Data fills land verbatim on `ModInstance::data`, keyed by slot id and in declaration order; the runtime never mounts, calls or interprets them.

A slot that declares a `capability` refuses fills from a mod that isn't granted it, and the load fails with `XriptError::ManifestValidation`. Role, hook, command and data fills are gated by `RuntimeOptions::capabilities`. Fragment fills are gated by the `granted_capabilities` passed to `load_mod`. That per-load set narrows nothing else: not the other fill kinds, and not bindings, which always check `RuntimeOptions::capabilities` at call time.

### Hook phases

`fire_hook(hook, &payload)` runs every handler registered for a hook, whatever phase it registered under. `fire_hook_phase(hook, phase, data)` runs one phase alone, the way the JavaScript runtimes' `fireHook(hook, { phase, data })` does:

```rust
rt.fire_hook_phase("save", "pre", Some(&json!({ "path": "/a" })))?;   // only hooks.save.pre handlers
rt.fire_hook_phase("save", "post", None)?;                             // no arguments
```

`data` is a single value: a plain object spreads to its values in key order, anything else is the one argument, and `None` passes nothing. A phase the hook does not declare, a hook with no phases, and an unknown hook all run nothing and return an empty list. Hook fills are unphased and never run on a phased fire. `fire_hook_phase_tagged` and the `_async` twins mirror `fire_hook`'s; `XriptHandle`, `BlockingHandle` and `XriptPool` each have `fire_hook_phase` too.

### A host that runs its own event bus

A host with its own event bus, its own catalogue and its own answer shapes, declares it as a top-level binding named `events` and sets `RuntimeOptions::host_events`:

```rust
let rt = create_runtime(manifest_json, RuntimeOptions {
    host_bindings,          // supplies the `events` namespace or function
    host_events: true,
    ..Default::default()
})?;
```

That binding is then the `events` mods see, in place of the built-in bus. It is installed like any other binding: capability-gated, called with caller identity, and sealed once the runtime is built, so no mod can replace or delete it (or any of its members). Construction fails with `XriptError::HostEvents` when the manifest declares no top-level `events` binding. A manifest `events` catalogue is allowed beside it; it documents the host's events and is wired to no script-visible bus. In this mode no script can subscribe to the built-in bus, so its host API (`emit`, `emit_tagged`, `emit_async`, `cancel_owned`, `declare_event`, on `XriptRuntime`, `XriptHandle` and `XriptPool`) fails with `XriptError::HostEvents` rather than answering an empty list. Hooks and event-typed slots are untouched. Without the option the built-in bus is installed as `events` over the binding, with or without a catalogue, and `binding-shadows-builtin` is raised. `spec/host-events-tests.json` is the conformance corpus.

### Values across the boundary

A host binding's arguments and return, hook and event payloads, export arguments, and every result are `serde_json::Value`. Two opt-ins make that boundary carry what JavaScript hosts see:

- **`RuntimeOptions::value_fidelity`** (off by default). `undefined`, `NaN`, `Infinity` and `-Infinity` cross as one-key marker objects instead of `null`: `{ "$xript": "undefined" }`, `{ "$xript": "NaN" }`, `{ "$xript": "Infinity" }`, `{ "$xript": "-Infinity" }`. A script value crossing out is encoded at any depth, so `echo(Infinity, undefined, 1)` reaches the binding as `[{"$xript":"Infinity"}, {"$xript":"undefined"}, 1]`; a marker crossing in is decoded back to the real value. It also returns an integral script number as an integer on every path: without it, `util.math.clamp(15, 0, 10)` reads `Number(10.0)` while `10` reads `Number(10)`. Four more markers carry what JSON has no room for: `{ "$xript": "bigint", "value": "-12" }` for a BigInt, `{ "$xript": "symbol", "description": "k" }` for a symbol passed as a binding's top-level argument or returned as a whole result (nested symbols follow JSON), `{ "$xript": "string", "units": [97, 55296] }` for a string holding a lone surrogate, and `{ "$xript": "cycle", "up": 1 }` for a back-reference to the container `up` levels out (only a cycle becomes one; a value reached twice without a cycle still crosses as two copies). The `value` module builds and reads markers: `special::undefined()`, `special::nan()`, `special::infinity()`, `special::neg_infinity()`, `special::number(f64)`, `special::bigint(n)`, `special::symbol(description)`, `special::utf16(&units)`, `special::cycle(up)`, `special::as_f64(&value)`, `special::is_undefined(&value)`, the `Special` and `Marker` enums, and the `XriptValue` trait (`value.as_js_number()`, `value.is_undefined()`, `value.special()`, `value.marker()`).

Whatever the setting, values cross the way `JSON.stringify` reads them: `toJSON` is applied (one that throws is skipped and the object crosses by its own properties), `Number`/`String`/`Boolean` wrappers unwrap to their primitive (`new Number(NaN)` is the `NaN` marker), each getter runs once, and a getter that throws fails the call with its own error. Values cross up to `MAX_DEPTH` (1024) levels deep in either direction; deeper fails with an error naming the binding. With value fidelity off, a lone surrogate becomes U+FFFD, and a BigInt or a cycle fails the call with an error naming the binding.
- **The `preserve_order` cargo feature** (off by default). Objects keep the key order the host wrote, in both directions, so `Object.keys`, `for..in`, `JSON.stringify` and a hook payload spread to arguments all see authored order. Without it, `serde_json` sorts keys, and `{ x, a }` calls a handler as `(a, x)`.

### Local (non-`Send`) bindings

`HostFn` is `Send + Sync` because the same bindings may serve a handle or a pool on threads of their own. A host whose state is not `Send` (an `Rc`, a `RefCell`, a handle into a single-threaded engine) and that drives an `XriptRuntime` on one thread can register closures with no such bound:

```rust
use xript_runtime::{create_local_runtime, LocalHostBindings, RuntimeOptions};

let state = Rc::new(RefCell::new(Vec::new()));
let mut local = LocalHostBindings::new();
let sink = state.clone();
local.add_function("note", move |args| { sink.borrow_mut().push(args[0].clone()); Ok(Value::Null) });
local.namespace("store").bind_sync("len", { let s = state.clone(); move |_| Ok(json!(s.borrow().len())) }).finish();

let rt = create_local_runtime(manifest, RuntimeOptions::default(), local)?;
```

`LocalHostBindings` is not part of `RuntimeOptions`, which is all an `XriptHandle` or `XriptPool` is built from, so local bindings can only ever reach an `XriptRuntime` (`XriptRuntime::with_local_bindings` or `create_local_runtime`). Because an `XriptRuntime` is itself `Send`, each local closure stays bound to the thread that registered it: called from another thread it throws in the script, and dropped on another thread it is leaked rather than dropped there. Async local bindings (`add_async_function`, `namespace(..).bind`) may return non-`Send` futures.

### Cargo features

| Feature | Default | What it does |
|---|---|---|
| `threads` | on | `XriptHandle`, `XriptPool`, and the watcher thread an async-mode call uses to notice its deadline while parked. Turn it off for a target with no threads; an async-mode call then re-polls itself while parked, so `timeout_ms` and cancellation still bound it. |
| `preserve_order` | off | Authored object key order across the host boundary (see above). |
| `bindgen` | off | Generates the QuickJS bindings with bindgen instead of using the ones `rquickjs-sys` ships (enables `rquickjs/bindgen`). Needed for targets without prebuilt bindings. Requires libclang. |

### Building for emscripten

`rquickjs-sys` 0.10 ships no bindings for `wasm32-unknown-emscripten`, and its `wasm32-wasip1` ones assume a 64-bit layout, wrong for 32-bit wasm. Build with the `bindgen` feature so bindings are generated for the real target, with libclang installed and pointed at the emscripten sysroot, and compile QuickJS's C as position-independent code so it can link into a `SIDE_MODULE=2`:

```toml
xript-runtime = { version = "0.11", default-features = false, features = ["bindgen"] }
```

```sh
rustup target add wasm32-unknown-emscripten
export LIBCLANG_PATH=/path/to/llvm/lib
export BINDGEN_EXTRA_CLANG_ARGS_wasm32_unknown_emscripten="--sysroot=$EMSDK/upstream/emscripten/cache/sysroot"
export CFLAGS_wasm32_unknown_emscripten="-fPIC"
cargo build --target wasm32-unknown-emscripten
```

Without admin rights, `python -m pip install --target <dir> libclang` provides libclang; point `LIBCLANG_PATH` at `<dir>/clang/native`.

A host executable linking the runtime may need a growable heap and a larger stack than emscripten's defaults: `RUSTFLAGS="-C link-arg=-sALLOW_MEMORY_GROWTH=1 -C link-arg=-sSTACK_SIZE=4MB"`. A release build of a small probe host comes to about 1.5 MB of uncompressed wasm.

For a pthreads build, keep the `threads` feature, add `-pthread` to `CFLAGS_wasm32_unknown_emscripten` (`-fPIC -pthread`), and build the rest of the module with `-pthread` too. Without pthreads, leave `threads` off: `XriptHandle` and `XriptPool` spawn std threads, which abort on a no-threads build.

## When to use this vs `@xriptjs/runtime`

| | `xript-runtime` | `@xriptjs/runtime` | `@xriptjs/runtime-node` |
|---|---|---|---|
| Language | Rust | JavaScript/TypeScript | JavaScript/TypeScript |
| Runs in browser | No | Yes | No |
| Sandbox mechanism | QuickJS (native) | QuickJS WASM | Node.js `vm` module |
| Async bindings | Native (`namespace_builder`) | Via asyncify WASM | Native `async`/`await` |
| Best for | Rust apps, game engines, native tools | Cross-platform, browser, edge | Node.js servers, CLI tools |

Use this crate when your host application is written in Rust. Use `@xriptjs/runtime` for JavaScript environments that need universal portability. Use `@xriptjs/runtime-node` for Node.js-only applications.

## Documentation

[xript.dev](https://xript.dev): full docs, getting started guide, and live demos.

## License

MIT
