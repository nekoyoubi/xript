# @xriptjs/runtime

Universal JavaScript runtime for [xript](https://github.com/nekoyoubi/xript). This is a QuickJS WASM sandbox that runs in the browser, Node.js, Deno, Bun, and anywhere else JavaScript runs.

[![npm](https://img.shields.io/npm/v/@xriptjs/runtime)](https://www.npmjs.com/package/@xriptjs/runtime)

## Install

```sh
npm install @xriptjs/runtime
```

## Usage

```javascript
import { initXript } from "@xriptjs/runtime";

const xript = await initXript();
const runtime = xript.createRuntime(
  {
    xript: "0.8",
    name: "my-app",
    bindings: {
      greet: {
        description: "Returns a greeting.",
        params: [{ name: "name", type: "string" }],
        returns: "string",
      },
    },
  },
  {
    hostBindings: { greet: (name) => `Hello, ${name}!` },
    console: { log: console.log, warn: console.warn, error: console.error },
  },
);

runtime.execute('greet("World")'); // => { value: "Hello, World!", duration_ms: ... }
runtime.dispose();
```

## What it does

- Runs user-provided JavaScript inside a QuickJS WASM sandbox
- Only functions declared in the manifest are available to scripts; everything else is blocked
- Supports capability-gated bindings, namespace bindings, hooks, and resource limits
- No `eval`, no `Function`, no access to the host environment

### v0.5.0

- cooperative cancellation via a `CancellationToken` on the runtime options; it interrupts in-flight execution at the next check point and surfaces a distinct cancellation error (not a timeout), with QuickJS interrupting mid-run
- opt-in capability audit channel: a hook reporting every allowed host-binding invocation as `{ binding, capability, at }`
- console severity: log/info/warn/error/debug plus a trace channel
- sandbox hard caps: host ceilings on memory, CPU time, and stack depth
- manifest `extends` with deep-merge so a manifest can inherit and override host bindings; mod manifests gained an optional `family` field for grouping
- host-invoke exports: mods declare named exports the host calls by name and whose return value it honors
- ES module mods via `entry.format: "module"`, which evaluates the entry as a real ES module (requires the async sandbox from `initXriptAsync`); top-level named exports auto-register as host-invokable, and external imports stay denied
- provider-role resolution: mods declare `contributions.provides` and the host calls `resolveRole(role)` (first-installed-wins, settings-overridable) to bind a logical role to a concrete export
- slot runtime resolver: ordering by priority, single/multiple cardinality, and capability enforcement on contributions
- DAP-shaped debug protocol: set/clear breakpoints by source position, pause/resume/step in/over/out, and inspect scopes, locals, and stack frames (requires the async sandbox)

## API

### `initXript(options?): Promise<XriptFactory>`

Loads the QuickJS WASM module and returns a factory for creating runtimes. Defaults to `@jitl/quickjs-singlefile-browser-release-sync` under the `browser` export condition and `@jitl/quickjs-wasmfile-release-sync` everywhere else.

### `initXriptAsync(options?): Promise<AsyncXriptFactory>`

Same as `initXript`, but creates runtimes that support async host bindings. Defaults to `@jitl/quickjs-singlefile-browser-release-asyncify` under the `browser` condition and `@jitl/quickjs-wasmfile-release-asyncify` everywhere else.

### Choosing a WASM build

Browser builds default to `singlefile` variants, which inline the WASM, so no bundler or dev server has to serve a sibling `.wasm` asset and Vite needs no `optimizeDeps` entries. Node, Deno, Bun and `workerd` keep the smaller `wasmfile` variants. The sync and asyncify builds live in separate modules, so a host that only calls `initXript()` never pulls the asyncify build into its bundle.

Both entry points accept an optional `variant` to override the default:

```javascript
import { initXript } from "@xriptjs/runtime";
import RELEASE_SYNC_WASMFILE from "@jitl/quickjs-wasmfile-release-sync";

const xript = await initXript({ variant: RELEASE_SYNC_WASMFILE });
```

Any variant must be published at exactly `QUICKJS_CORE_VERSION`, the `quickjs-emscripten-core` version this package pins. A mismatched variant throws `QuickJSVariantMismatchError` at load instead of failing at the first host call with `QuickJSContext had no callback with id 0`. The four release builds ship as dependencies; install any other variant you name.

### `factory.createRuntime(manifest, options): XriptRuntime`

Creates a sandboxed runtime from a manifest object and host binding implementations.

**Options:**
- `hostBindings`: object mapping binding names to host functions
- `capabilities`: array of capability names to grant
- `console`: `{ log, warn, error }` for script console output
- `onHookError`: called once for each hook handler, hook fill, `events` subscriber, or fragment lifecycle handler that threw, with `{ kind, id, phase, mod, name, message, stack }`. Results are unchanged by it
- `onUnhandledRejection`: accepted but never called. The QuickJS-WASM build this package runs on does not expose the engine's promise rejection tracker, so the runtime cannot tell a handled rejection from an unhandled one; setting the option warns once at creation through `console`. `@xriptjs/runtime-node`, `xript-runtime`, and `Xript.Runtime` support it

### `runtime.execute(code): ExecutionResult`

Executes JavaScript code in the sandbox. Returns `{ value, duration_ms }`. A script that ends in a promise, or calls an async binding, belongs in `runtime.executeAsync(code)`; `execute` throws instead.

### `runtime.fireHook(name, options?): unknown[]`

Fires a hook by name, calling all registered handlers. Returns an array of handler return values. A handler that throws, or that returns a promise, contributes `undefined`; `onHookError` hears why.

### `runtime.fireHookAsync(name, options?): Promise<unknown[]>`

Fires a hook as `fireHook` does, then awaits each handler's promise before reading it. A promise that rejects contributes `undefined`.

### `runtime.emit(id, payload?): unknown[]` and `runtime.emitAsync(id, payload?): Promise<unknown[]>`

Emits an event to its `events` subscribers and returns their results in order. As with hooks, a subscriber that returns a promise contributes `undefined` to `emit` and `onHookError` hears an `AsyncHandlerError`; `emitAsync` awaits each promise before reading it.

### `runtime.dispose()`

Frees the WASM sandbox resources.

## When to use this vs other runtimes

| | `@xriptjs/runtime` | `@xriptjs/runtime-node` | `xript-runtime` (Rust) |
|---|---|---|---|
| Runs in browser | Yes | No | No |
| Runs in Node.js | Yes | Yes | No |
| Sandbox mechanism | QuickJS WASM | Node.js `vm` module | QuickJS (native) |
| Zero dependencies on Node | Yes | Requires Node.js | Rust crate |
| Performance | Good (WASM overhead) | Native V8 speed | Native QuickJS speed |
| Async bindings | Real promises (`initXriptAsync`) | Native `async`/`await` | Native (rquickjs) |

Use this package when you need **universal portability** (browser, edge, serverless). Use `@xriptjs/runtime-node` when you're Node.js-only and want native V8 performance. Use `xript-runtime` when your host application is written in Rust.

## Documentation

[xript.dev](https://xript.dev): full docs, getting started guide, and live demos.

## License

MIT
