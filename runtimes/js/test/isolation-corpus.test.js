import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { initXript, initXriptAsync } from "../dist/index.js";

const corpus = JSON.parse(readFileSync(fileURLToPath(new URL("../../../spec/isolation-tests.json", import.meta.url)), "utf8"));

const hostBindings = () => ({ log: (x) => `log:${x}`, ns: { get: (x) => `get:${x}` } });

async function runCase(xript, testCase, debug = false) {
	const logs = [];
	const runtime = await xript.createRuntime(corpus.host, {
		hostBindings: hostBindings(),
		console: { onLog: (_severity, ...args) => logs.push(args) },
		...(debug ? { debug: { onStopped() {} } } : {}),
	});
	try {
		runtime.loadMod(corpus.a.manifest, { fragmentSources: { [corpus.a.manifest.entry.script]: corpus.a.source } });
		const probes = debug ? runtime.execute(corpus.debugCase.probes).value : null;
		if (!debug) assert.deepEqual(runtime.execute(corpus.internals).value, [], "internals visible to scripts");
		try {
			runtime.loadMod(corpus.b, { fragmentSources: { [corpus.b.entry.script]: testCase.tamper } });
		} catch {
			// a tamper that throws while loading is still a tamper; the corpus ignores the failure
		}
		runtime.invokeModExport("a", "setup", []);
		logs.length = 0;
		for (const step of corpus.steps) {
			const label = JSON.stringify(step);
			if ("fire" in step) {
				const options = "phase" in step ? { phase: step.phase, data: step.data } : { data: step.data };
				assert.deepEqual(runtime.fireHook(step.fire, options), step.expected, label);
			} else if ("fragment" in step) {
				assert.equal(runtime.fireFragmentHook(step.fragment, step.lifecycle).length, step.ops, label);
			} else if ("invoke" in step) {
				const invoke = () => ("mod" in step ? runtime.invokeModExport(step.mod, step.invoke, []) : runtime.invokeExport(step.invoke, []));
				if ("throws" in step) {
					assert.throws(invoke, (error) => error.message.includes(step.throws), label);
					continue;
				}
				const value = invoke();
				if ("logs" in step) assert.deepEqual(logs.map((args) => args.join(" ")), step.logs, label);
				else assert.deepEqual(value, step.expected, label);
			} else if ("emit" in step) {
				assert.deepEqual(runtime.emit(step.emit, step.payload), step.expected, label);
			} else if ("execute" in step) {
				if ("throws" in step) assert.throws(() => runtime.execute(step.execute), (error) => error.message.includes(step.throws), label);
				else assert.deepEqual(runtime.execute(step.execute).value, step.expected, label);
			} else if ("fireAsync" in step) {
				assert.deepEqual(await runtime.fireHookAsync(step.fireAsync, { data: step.data }), step.expected, label);
			} else if ("invokeAsync" in step) {
				assert.deepEqual(await runtime.invokeModExportAsync(step.mod, step.invokeAsync, []), step.expected, label);
			} else if ("emitAsync" in step) {
				assert.deepEqual(await runtime.emitAsync(step.emitAsync, step.payload), step.expected, label);
			} else if ("executeAsync" in step) {
				assert.deepEqual((await runtime.executeAsync(step.executeAsync)).value, step.expected, label);
			} else {
				assert.fail(`unknown step ${label}`);
			}
		}
		if (debug) {
			assert.ok(probes.length > 0, "a debug session installs probes");
			assert.deepEqual(runtime.execute(corpus.debugCase.probes).value, probes, "a probe was deleted");
			assert.deepEqual(runtime.execute(corpus.debugCase.locked).value, [], "a probe is writable or configurable");
		}
	} finally {
		runtime.dispose();
	}
}

for (const variant of ["sync", "async"]) {
	describe(`isolation corpus (${variant} sandbox)`, () => {
		let xript;
		before(async () => {
			xript = variant === "sync" ? await initXript() : await initXriptAsync();
		});
		for (const testCase of corpus.cases) {
			it(testCase.name, () => runCase(xript, testCase));
		}
		if (variant === "async") {
			it(corpus.debugCase.name, () => runCase(xript, corpus.debugCase, true));
		}
	});
}
