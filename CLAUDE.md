# CLAUDE.md

## What is xript?

xript is a platform specification for making any application moddable. Users write JavaScript; xript standardizes the bindings, capability model, sandboxing guarantees, documentation, and tooling. See [spec/vision.md](spec/vision.md) for the full vision.

## Repository Structure

This is a monorepo managed via npm workspaces.

```
xript/
├── spec/           # the specification (manifest schema, capability model, etc.)
├── crates/         # shared Rust crates
│   └── xript-expr/ # the xript Expression Grammar (XEG), parser + evaluator, zero deps
├── runtimes/       # language-specific runtime implementations
│   ├── js/         # universal runtime (@xriptjs/runtime, QuickJS WASM sandbox)
│   ├── node/       # Node.js-optimized runtime (@xriptjs/runtime-node, vm-based)
│   ├── rust/       # native Rust runtime (xript-runtime, QuickJS via rquickjs)
│   └── csharp/     # C# runtime (Xript.Runtime, Jint sandbox)
├── renderers/      # fragment renderer implementations
│   └── ratatui/    # terminal renderer (xript-ratatui, Ratatui widgets)
├── tools/          # ecosystem tooling (validator, typegen, docgen, init, sanitize, wiz)
│   └── wiz/        # interactive TUI wizard (xript-wiz, powered by xript fragments)
├── docs/           # documentation site (Astro + Starlight), deployed to xript.dev
└── examples/       # example manifests and integrations
```

## Tech Stack

- **Docs site**: Astro with Starlight, deployed to GitHub Pages via GitHub Actions (live demos depend on `@xriptjs/runtime` -- CI builds sanitize, validate, then runtime before docs)
- **Package management**: npm workspaces
- **Language**: TypeScript throughout
- **Runtime sandbox (js)**: QuickJS compiled to WASM via `quickjs-emscripten-core` plus the two release variants (`@jitl/quickjs-wasmfile-release-sync` for `initXript`, `@jitl/quickjs-wasmfile-release-asyncify` for `initXriptAsync`); each variant sits in its own module (`src/quickjs-sync.ts` / `src/quickjs-async.ts`) so a sync-only host never bundles the asyncify build. Runs in browser, Node, Deno, and more
- **Runtime sandbox (node)**: Node.js `vm` module with `codeGeneration: { strings: false, wasm: false }`
- **Runtime sandbox (rust)**: QuickJS via `rquickjs` (native), for Rust host applications
- **Runtime sandbox (csharp)**: Jint (pure C# JS interpreter), for .NET host applications
- **Fragment renderer (ratatui)**: `xript-ratatui` crate renders `application/x-ratatui+json` fragments as native Ratatui terminal widgets
- **Expression grammar**: `xript-expr` (Rust) and `@xriptjs/sanitize`'s `expr`/`interpolate` modules (TS) implement XEG, the one grammar behind `data-if`, `data-bind`, and `{{ }}` interpolation. Held to `spec/expression-tests.json` by every runtime and the Ratatui renderer
- **Test runner**: Node.js built-in test runner (`node --test`), xUnit for C#

## Development Commands

```sh
npm install                            # install all workspace dependencies
npm run dev                            # run the docs site locally on port 4351 (alias of docs:dev)
npm run docs:dev                       # run the docs site locally on port 4351
npm run docs:build                     # build the docs site for production

# build and test individual packages (build sanitize first — runtimes depend on it;
# build validate before running the Node runtime's tests — its extends corpus imports it)
npm run build --workspace=tools/sanitize           # build the HTML sanitizer
npm test --workspace=tools/sanitize                # run sanitizer tests
npm run build --workspace=runtimes/js              # build the universal runtime
npm test --workspace=runtimes/js                   # run universal runtime tests
npm run build --workspace=runtimes/node            # build the Node.js runtime
npm test --workspace=runtimes/node                 # run Node.js runtime tests
npm run build --workspace=tools/validate            # build the validator
npm test --workspace=tools/validate                 # run validator tests
npm run build --workspace=tools/typegen            # build the type generator
npm test --workspace=tools/typegen                 # run typegen tests
npm run build --workspace=tools/docgen             # build the doc generator
npm test --workspace=tools/docgen                  # run docgen tests
npm run build --workspace=tools/init               # build the init CLI
npm test --workspace=tools/init                    # run init tests
npm run build --workspace=tools/cli                # build the unified CLI
npm test --workspace=tools/cli                     # run CLI tests

# build and test Rust packages
cd crates/xript-expr && cargo test                 # run the expression grammar corpus (13 suites)
cd runtimes/rust && cargo build                    # build the Rust runtime
cd runtimes/rust && cargo test                     # run Rust runtime tests
cd renderers/ratatui && cargo build                # build the Ratatui fragment renderer
cd renderers/ratatui && cargo test                 # run Ratatui renderer tests
cd tools/wiz && cargo build                        # build the TUI wizard
cd tools/wiz && cargo test                         # run TUI wizard tests

# build and test the C# runtime
dotnet build runtimes/csharp/Xript.Runtime.sln     # build the C# runtime
dotnet test runtimes/csharp/Xript.Runtime.sln      # run C# runtime tests

# unified CLI (run from repo root after npm install)
npx xript validate <manifest.json>     # validate a manifest (resolves `extends` first)
npx xript typegen <manifest.json>      # generate TypeScript definitions (stdout)
npx xript typegen <m.json> -o out.d.ts # generate TypeScript definitions (file)
npx xript typegen <m.json> --ambient   # emit ambient .d.ts declaring the `xript` global (mod authoring)
npx xript docgen <m.json> -o docs/     # generate markdown documentation
npx xript init                         # scaffold a new xript project (interactive)
npx xript init --yes                   # scaffold with defaults (no prompts)
npx xript init --mod                   # scaffold a new mod project
npx xript init --mod --typescript      # scaffold an ESM TypeScript mod project
npx xript sanitize <file.html>         # sanitize an HTML fragment
npx xript scan src/ --manifest m.json  # scan @xript annotations into manifest
npx xript describe <m.json>            # summarize a host's bindings/hooks/slots/capabilities
npx xript score <m.json> --min N       # rate moddability capacity, with a CI gate
npx xript score-diff <m.json> --baseline b.json  # capacity regression gate (--min-delta N)
npx xript lint <m.json> --strict       # findings-based reviewer (errors/warnings/info)
npx xript run <mod> <entry.js> --export <name>  # load a mod, invoke an export (bare run supplies no host bindings)
npx xript run --app h.json --harness x.json --steps s.json  # run a scenario against a synthetic (stub-binding) host
npx xript guide <topic>                # print xript authoring doctrine by topic
npx xript mcp                          # run @xriptjs/cli as a Model Context Protocol server (stdio)

# run example demos
node examples/expression-evaluator/src/demo.js  # tier 1 demo
node examples/plugin-system/src/demo.js          # tier 2 demo
node examples/game-mod-system/src/demo.js        # tier 3 demo
node examples/ui-dashboard/src/demo.js           # fragment protocol demo
```

## Conventions

- TypeScript for all new code
- Self-documenting code preferred over inline comments (see global rules)
- JSDoc for public API documentation
- Commit messages follow the project's commit style guide (short header < 50 chars, past tense, markdown bullets for details)
- PRs merged with merge commits (not squash) to preserve full history

## Release Process

Versions are unified across all 12 published packages. Two scripts handle the mechanics:

1. **`npm run version:bump <version>`** — syncs the version across all 16 package files (npm, Rust, C#) and internal dependency references. Run `npm install` after to refresh the lockfile.
2. **`npm run release`** — creates a GitHub Release from the current version in the packages and the matching `CHANGELOG.md` section. Triggers all publish workflows automatically.

**When preparing a release PR, always:**
- Run `npm run version:bump <version>` and `npm install`
- Add/update the `CHANGELOG.md` entry for the new version (run through Elle — it's user-facing copy)
- The user runs `npm run release` after merge — no arguments needed, it reads the version from the packages

**The user should never need to run `version:bump` directly.** That's Claude's job during PR prep.

## Changelog

A top-level `CHANGELOG.md` tracks all releases. Follow these rules:

- **When to update**: every PR that ships user-facing changes (features, fixes, breaking changes, new packages). Skip internal refactors, CI tweaks, and doc typo fixes.
- **Format**: version header, followed by past-tense bullet points. Sub-bullets for implementation detail. Backtick all code references. Versions are not named — the header carries the version and nothing else. Entries through v0.8.0 carry themes for historical reasons; nothing after them does.
- **Voice**: run changelog entries through Elle before committing — this is user-facing copy.
- **Scope**: one top-level changelog for the whole monorepo. Reference specific packages inline with backticked names when a change is package-specific (`@xriptjs/sanitize`, `xript-runtime`, etc.).
- **No dates in headers**: versions are tagged in git; dates go stale in text.
- **Test counts table**: include a before/after test count table at the bottom of each version entry.

## Current State

v0.11.0 (12230 tests across 14 packages) is a release about failures being loud and the four runtimes agreeing on what a sandbox is. Opt-in channels a host can listen on: `exportRefs` refuses or reports a mod whose fills name a missing export (`unchecked-export-ref` deprecation when unset) plus a `ModInstance.exports` list, `onHookError` for swallowed hook/event/fragment-lifecycle failures, `onUnhandledRejection` (not on the QuickJS-WASM build, which has no tracker), `countHostTime: false` to keep host time off a mod's clock, and Node `budgetContinuations`. Load-time diagnostics for duplicate top-level functions, crossing notices through the console handler for values that can't cross, `fireHookAsync`/`emitAsync` so a handler's promise is awaited, never `{}`. Parity moves: one promised globals list (`spec/globals-tests.json`), sloppy classic entries everywhere (`spec/script-mode-tests.json`), the built-in `events` bus always installed outside host events mode, typed `data-bind` props, `Error` results with name/message/stack, Node outbound values as plain data, continuations credited to the mod that queued them with per-handler drains on host-started fires (`spec/caller-continuation-tests.json`). Security: C# `ShadowRealm` and `Generator` string-compile holes, JS bulk reads running mod setters, Node export-call hijack, unbudgeted continuations. Rust starts about 6x faster bare and gains `compile`/`execute_compiled`. Schemas are at `$id` v0.11 with v0.10 frozen in `spec/history`.

v0.10.2 shipped (10908 tests across 14 packages), a patch for a host that owns its own event bus: 0.10.1's sealing closed the only way such a host could put its bus on `events`, so an opt-in host option (`hostEvents` / `host_events` / `HostEvents`) installs the manifest's top-level `events` binding as `events`, sealed like any binding, with the built-in bus's host API refused in that mode and typegen typing a declared `events` binding as itself (`spec/host-events-tests.json`). Rust and C# still differ from JS without the option: they leave a top-level `events` binding alone when the manifest has no catalogue, where JS always installs the built-in bus.

v0.10.1 shipped (10855 tests across 14 packages), a patch about the four runtimes agreeing value by value and the sandbox holding under hostile mods. Every value-crossing difference between the JS reference and Rust/C# is settled against shared corpora (`spec/value-fidelity-tests.json` with `bigint`/`symbol`/`string`/`cycle` markers, `spec/async-tests.json`, `spec/console-tests.json`, `spec/reentrancy-tests.json`, `spec/binding-error-tests.json`); security fixes for stack exhaustion that could kill or corrupt the host (`spec/stack-tests.json`), host-manifest names spliced into generated source (`spec/names-as-data-tests.json`), and cross-mod tampering with internals and globals (`spec/isolation-tests.json`, internals host-only, globals sealed); Rust re-entry from a binding no longer deadlocks (`RetainedCallback::call_async` added); Rust binding calls about 10x and host-to-script calls 15 to 35x cheaper. Behaviour changes are listed at the top of its changelog entry.

v0.10.0 shipped (8102 tests across 14 packages), a release about what a real host needs once it embeds xript in an engine on desktop and the web. Retained callbacks (`"retain": true`, `spec/callback-tests.json`), a full `events` bus on one shared kernel in every runtime (`spec/event-bus-tests.json`), caller identity (`withCaller` / `HostCallInfo`), optional bindings with `xript.has` and live accessor members, a deprecation channel (`onDeprecation`, `spec/deprecations.md`), and for Rust: `LocalHostBindings` for non-`Send` hosts, `fire_hook_phase`, a native compiled-once bridge, a `threads` feature, a `bindgen` feature with a verified `wasm32-unknown-emscripten` build, and opt-in `value_fidelity` / `preserve_order`. XEG gained a machine-readable reference (`spec/expression-reference.json`) and a three-way differential fuzzer (`npm run fuzz:xeg`); Rust and C# were moved onto TypeScript's behavior wherever they diverged. Governing rule for the release: nothing changes for an existing host or mod unless it fixes a silent bug or moves an outlier runtime onto what JavaScript already does; everything else is opt-in or additive. Schemas are at `$id` v0.10 with v0.9 frozen in `spec/history`.

v0.9.0 shipped (6330 tests across 14 packages), a release about the sandbox boundary telling the truth. Security: a full host escape in `@xriptjs/runtime-node` closed (host built-ins and raw host values reached the vm context; the sandbox now keeps its own realm and every value crossing in is rebuilt there), a function-constructor eval hole closed in all four runtimes (`spec/escape-tests.json`), floating sandbox rejections contained so a Node sandbox can't kill its host, and script functions never cross out as callables (`spec/marshal-out-tests.json`). Features: call-scoped host callbacks (`spec/callback-tests.json`), `data-each`/`data-key` repeats with keyed patches (`spec/repeat-tests.json`), loud mod loading with an `entryErrors` policy (`spec/mod-load-tests.json`), `removeAttr` and a host-side applier conformance table (`spec/fragment-applier-tests.json`, `runFragmentApplierConformance`), validate/typegen/docgen agreement on one typeRef parser plus `variadic` params, version pinning across CLI and MCP (`--spec`, `version`; schema `$id` v0.9 with v0.8 frozen in `spec/history`), a browser-safe `@xriptjs/validate/core` driving the Fragment Workbench, a Vite-safe singlefile QuickJS default for browsers, and an opt-in yielding `RuntimeMode::Async` in the Rust runtime (`spec/execution.md`). v0.8.1 before it was a toolchain consistency pass: unknown top-level manifest keys warn instead of error, the mod-manifest schema opens at the top level, and MCP `xript_validate` agrees with the CLI. The v0.8.0 pillar underneath: the fragment protocol had always been documented as format-agnostic while every runtime collapsed a fragment to an HTML string before the host saw it, and an unregistered format silently fell through to `sanitizeHTML()`. Now a host declares which formats it intakes and which vocabularies each speaks, the runtime returns a validated tree instead of a flattened string, and an unregistered format is a hard error. Under that pillar ran a long security and correctness pass — a real `data-if` sandbox escape closed (expression evaluation was leaking to host JS outside QuickJS), the three expression sites unified under one grammar (XEG) held to a shared corpus across all five evaluators, the HTML sanitizer rebuilt on a shared allow-list port with mXSS/content-loss holes closed and a URI-scheme allow-list refusing `javascript:`/`vbscript:`, and `@xriptjs/runtime`'s install cut from 9.32 MiB to 1.52 MiB by loading only the QuickJS variant a host selects. All four runtimes are kept at parity against shared contracts (capability corpus, extends corpus, sanitizer corpus, fragment-vocabulary corpus, fragment-op corpus, expression corpus).

- **Spec**: manifest schema (`spec/manifest.schema.json`, `$id` at v0.11 with v0.10 frozen in `spec/history` and v0.9/v0.8/v0.7/v0.6/v0.3 alias resolution) with `slots`, `extends` inheritance, `reserved` flags, top-level `events`, a top-level `vocabularies` block (reusable node vocabularies, `html` a built-in referenced by name), a `libraries` allow-list (capability-gated importable libraries), open enums, and `$schema` overlay extensibility; capability model (`spec/capabilities.md`, prefix-subsumption + read/write mode lattice, `capabilityRef` grammar, conformance corpus `spec/capability-tests.json`); mod manifest built around `fills` keyed by host slot id (fragment, role, hook-handler, and pure-data fills are all slot fills; legacy `fragments[]`/`contributions` accepted as deprecated, mixing them with `fills` is an error); fragment protocol + format registry + vocabulary model (`spec/fragments.md`, `spec/fragment-formats.md` — a host declares which formats it intakes and the ordered vocabularies each format scopes; the runtime returns a validated tree, an unregistered format is a hard error, conformance corpora `spec/fragment-vocabulary-tests.json` + fragment-op tests generated from the reference impl and asserted by every runtime); one expression grammar (XEG, `spec/expressions.md`) behind `data-if`/`data-bind`/`{{ }}`, held to `spec/expression-tests.json` across all five evaluators; hooks as event-typed slots with live `events.on`/`emit` delivery (`spec/hooks.md`); ES module authoring + approved libraries (`spec/modules.md` — default-deny imports, allow-list lift, import-clean rule); host harness (`spec/harness.md` + descriptor/steps schemas — stub bindings, journals, library sources, replayable scenarios); naming grammars split on purpose (`spec/bindings.md` Two Grammars); DAP-shaped debug protocol; capability-grant data shapes; HTML sanitizer conformance suite; annotation tags
- **HTML Sanitizer**: `@xriptjs/sanitize` -- pure string-based HTML+JSML sanitizer, no DOM dependency, rebuilt on a shared allow-list port that serializes from the tree it already builds (one traversal for markup and removal report, always well-formed output), URI-scheme allow-list refusing `javascript:`/`vbscript:`, mXSS and content-loss holes closed, XEG `expr`/`interpolate` modules, `data-each` repeat expansion, SVG `<title>`/`<desc>`, canonical JSON projection of object props, 971 tests
- **Universal Runtime**: `@xriptjs/runtime` -- QuickJS WASM sandbox (install trimmed to 1.52 MiB via `quickjs-emscripten-core`, loading only the sync or asyncify variant a host selects) with subsumption-based capability enforcement (+ audit), live events, approved-library module loading, `fills`-native `loadMod`, format registry + vocabulary validation returning a validated fragment tree, export-backed hook fills, ES modules, host-invoke exports, slot/role resolution, `extends`, debug protocol, hard caps + cancellation, call-scoped callbacks, singlefile browser default with variant version check, 3656 tests
- **Node.js Runtime**: `@xriptjs/runtime-node` -- Node vm sandbox at full parity (`SourceTextModule` linking for approved libraries, fills, events, subsumption, format registry + vocabulary trees, own-realm marshalling, rejection containment), 2524 tests
- **Rust Runtime**: `xript-runtime` -- native QuickJS via rquickjs at parity (library resolver/loader with load-phase gating, `normalize_mod_fills`, `cap_match` subsumption, events, hooks, `XriptHandle`, vocabulary model + tree contract on the `j5ml` crate, opt-in `RuntimeMode::Async` on rquickjs `AsyncRuntime`), 690 tests
- **C# Runtime**: `Xript.Runtime` -- Jint sandbox at full parity (Modules.Add library registration, `FillsNormalizer`, subsumption, events, vocabulary model hand-rolled on `System.Text.Json`, HTML sanitizer replaced with the shared allow-list port), 3054 tests
- **Ratatui Renderer**: `xript-ratatui` -- fragment renderer for Ratatui terminal apps, 60 tests
- **Expression Grammar**: `xript-expr` -- Rust parser + evaluator for XEG (the one grammar behind `data-if`/`data-bind`/`{{ }}`), zero deps, held to `spec/expression-tests.json`, 19 tests
- **TUI Wizard**: `xript-wiz` -- interactive TUI wizard dogfooding the ecosystem, 38 tests
- **Unified CLI**: `@xriptjs/cli` -- single `xript` command (validate, typegen, docgen, init, sanitize, scan, describe, score, score-diff, lint, run, guide) plus the host harness (`run --harness --steps`, `createHarnessSession`/`runSteps` exported) and `xript mcp` with persistent harnessed sessions (`xript_host_load`/`xript_host_step`/`xript_host_journal`/`xript_host_list`/`xript_host_unload`), `xript://spec/*` and `xript://guidance/*` resources, `--spec`/`version` pinning, 136 tests
- **Toolchain**: validator (subsumption-aware `crossValidate`/`lint`/`score`, exported `satisfies`/`grantedSatisfies` bound to the capability corpus, fill-payload checks, fragment-tree vocabulary validation, resolved-scope `lint` findings, `extends` + `$schema` resolution, browser-safe `/core` entry, version pinning, 590 tests), typegen (ambient mod declarations incl. `declare module` stubs for approved libraries, per-node `[name, props, ...children]` tuple types over a vocabulary, event-typed-slot hook fold, open enums, reserved-word-safe output, 222 tests), docgen (Libraries section, per-format node tables, hook-slot fold, shared capability predicate, 193 tests), init (modern `fills` scaffolds with a runnable harness demo, 55 tests), sanitizer (971 tests)
- **Examples**: `expression-evaluator/`, `plugin-system/`, `game-mod-system/`, `ui-dashboard/` and `svelte-fragment-renderer/` (both loading `fills` natively, no conversion shims)
- **Developer Experience**: xript.dev restructured by reader role (Start Here / Doctrine / Hosting xript / Authoring Mods / Specification / Runtimes / Tools); spec pages and the `/changelog/` page generated from the repo sources at build; every schema served at its `$id` URL with version aliases; a zero-to-first-mod walkthrough; explicit prerequisites and `command not found` rescue notes on the entry pages
- **Publishing**: all npm packages under `@xriptjs` scope (OIDC trusted publishing), Rust crates on crates.io, C# on NuGet; publish workflows trigger on GitHub Release creation

## Key Design Decisions

- **The manifest is the product**: everything derives from the manifest schema (types, docs, validation)
- **Safety is non-negotiable**: no eval, no sandbox escape, default-deny capabilities. Every function constructor is locked in every runtime, a sandbox that shares the host's engine (Node) rebuilds every value crossing in inside its own realm, and functions never cross out as callables; host callbacks are call-scoped proxies on the calling script's budget
- **JavaScript is the modding language**: not because it's perfect, but because it's known
- **Incremental adoption**: four tiers (expressions only, simple bindings, advanced scripting, full feature)
- **Universal portability**: QuickJS WASM sandbox runs anywhere JavaScript runs (browser, Node, Deno, Bun, Cloudflare Workers)
- **Fragments are inert templates**: all dynamic behavior routes through the sandbox (data-bind for values, data-if for visibility, events for interaction, command buffer for mutations)
- **Three smart attributes only**: `data-bind`, `data-if`, and `data-each` (with its `data-key` modifier) are the hard wall — everything beyond that goes through the sandbox fragment API. Repeat earned its place because it is presentation and it is total: a non-array or failing expression renders zero copies. All three carry XEG, one grammar with one set of semantics in all five evaluators; `{{ }}` interpolation is that same grammar in a text position, opt-in per fill, and refused in attribute values because a prop's sink judges a whole value and cannot judge one assembled from halves
- **Host declares slots, mods fill them**: the contribution surface is one concept — a host declares typed slots (each slot's `accepts` type governs what a valid fill looks like and what the host does with it: mount, call, resolve, or fire), and a mod contributes through a single `fills` object keyed by slot id. Fragments, provider roles, and hook handlers are all just fills of slots of a particular type, not separate top-level surfaces. Legacy `fragments[]` / `contributions` / standalone `hooks` are accepted with deprecation warnings
- **More extensible, not less**: the framework defaults toward openness; a restriction is permitted only when it genuinely buys convenience or security the framework couldn't otherwise provide, and must justify itself plainly. This is why the manifest top level accepts `$schema` overlays, remote schema resolution is allowed-unless-opted-out, and the mod `license` field exists
- **Manifests inherit**: a manifest names base manifests in `extends`, resolved and deep-merged base-then-child before validation. A child can add-new, fill an `abstract` base type, or `refine` a concrete one; any other collision errors so inheritance never silently clobbers. The same resolver runs across all four runtimes and across `validate` / `typegen` / `docgen`
- **Score measures capacity, lint finds problems**: `xript score` rates how much extension surface a host exposes against the ceiling of exposing all of it (capacity, not how much a mod set exercises it); `xript lint` is the actionable findings list behind the number. Analyzers live in `@xriptjs/validate` so hosts can import them
- **Fragments carry a validated tree, not a flattened string**: the fragment protocol is genuinely format-agnostic — a host declares a format registry (which formats it intakes) and a `vocabularies` block (reusable node sets, `html` built-in), a format names its syntax plus the ordered vocabularies in scope, and the runtime returns a validated tree. An unregistered format is a hard error, not a silent pass to `sanitizeHTML()`. A declared vocabulary is checkable (`validate` rejects a misspelled node at CI), typeable (`typegen` emits a `[name, props, ...children]` tuple per node), and documentable (`docgen` publishes a node table per format). All four runtimes cut at parity against shared fragment-vocabulary/fragment-op corpora generated from the reference impl
- **JSML is core**: `application/jsml+json` (J5ML array format) is a built-in fragment format — native JSON markup with no escaping, case-sensitive with an open tag namespace so PascalCase component nodes survive; attribute order is Unicode-code-point normalized on serialization; every runtime depends on the published j5ml implementation (`@nxis/j5ml`, the `j5ml` crate, the `J5ml` package)
- **Mods compile to ES modules**: `entry.format: "module"` evaluates a real ES module; top-level named exports auto-register as host-invokable. No external imports, no CommonJS — `require`/`module.exports` fail loudly. TypeScript authoring is first-class via `typegen --ambient`
- **Runtimes stay persistence-agnostic**: record types are described through the `types` surface; the host owns storage. Capability-grant shapes are schemas only — grant policy and prompt UX stay host-side
- **Engine fidelity is documented, not faked**: the debug protocol uses DAP vocabulary across all four runtimes but per-engine limits (rquickjs has no per-line hook, QuickJS-WASM needs the async sandbox, Jint pauses on the engine thread) are surfaced rather than papered over
