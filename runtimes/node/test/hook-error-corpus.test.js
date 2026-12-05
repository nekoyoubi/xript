import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";

const load = (name) => JSON.parse(readFileSync(fileURLToPath(new URL(`../../../spec/${name}`, import.meta.url)), "utf8"));
const corpus = load("hook-error-tests.json");
const rejections = load("rejection-tests.json");
const SINKS = ["none", "record", "throw"];

/**
 * Both corpora run in a child process under Node's default rejection policy. A sandbox
 * rejection nobody handles reaches the process's `unhandledRejection` event, where the runtime
 * contains it and hands it to `onUnhandledRejection`; in this process the test runner listens
 * for that event too and would fail the test on it. The child records every step's result and
 * every notice its sink heard, and this file asserts them.
 */
const CHILD = `
const { readFileSync } = await import("node:fs");
const { createRuntime } = await import(process.argv[1]);
const load = (path) => JSON.parse(readFileSync(path, "utf8"));
const hookCorpus = load(process.argv[2]);
const rejectionCorpus = load(process.argv[3]);
const QUIET = { log() {}, warn() {}, error() {} };
const normalize = (value) => (value === undefined ? null : JSON.parse(JSON.stringify(value)));
const macrotask = () => new Promise((resolve) => setImmediate(resolve));
const plain = (notice) => ({ ...notice });
function modManifest(mod) {
	const exports = Object.fromEntries((mod.exports ?? []).map((name) => [name, { description: name }]));
	const entry = mod.exports ? { script: "main.js", exports } : "main.js";
	return { xript: "0.10", name: mod.name, version: "1.0.0", entry, ...(mod.fills ? { fills: mod.fills } : {}) };
}
function sinkOptions(sink, key, heard) {
	if (sink === "record") return { [key]: (notice) => heard.push(plain(notice)) };
	if (sink === "throw") return { [key]: () => { throw new Error("sink"); } };
	return {};
}
async function run(testCase, sink, manifest, key, bindings, runStep) {
	const heard = [];
	const steps = [];
	const runtime = createRuntime(manifest, { hostBindings: bindings, capabilities: [], console: QUIET, ...sinkOptions(sink, key, heard) });
	try {
		if (testCase.host) runtime.execute(testCase.host);
		for (const mod of testCase.mods ?? []) runtime.loadMod(modManifest(mod), { fragmentSources: { "main.js": mod.source } });
		await macrotask();
		for (const step of testCase.steps) {
			heard.length = 0;
			let actual;
			let failure = null;
			try {
				actual = await runStep(runtime, step);
			} catch (error) {
				failure = String(error && error.message);
			}
			await macrotask();
			await macrotask();
			steps.push({ actual: normalize(actual), heard: [...heard], failure });
		}
	} finally {
		runtime.dispose();
	}
	return steps;
}
const results = { hooks: {}, rejections: {} };
for (const testCase of hookCorpus.cases) {
	for (const sink of ["none", "record", "throw"]) {
		results.hooks[testCase.name + "|" + sink] = await run(testCase, sink, hookCorpus.manifest, "onHookError", { secret: () => "s3cret" }, async (runtime, step) => {
			const options = { ...(step.phase ? { phase: step.phase } : {}), ...("data" in step ? { data: step.data } : {}) };
			if ("fire" in step) return runtime.fireHook(step.fire, options);
			if ("fireAsync" in step) return await runtime.fireHookAsync(step.fireAsync, options);
			if ("emit" in step) return "payload" in step ? runtime.emit(step.emit, step.payload) : runtime.emit(step.emit);
			if ("emitAsync" in step) return await ("payload" in step ? runtime.emitAsync(step.emitAsync, step.payload) : runtime.emitAsync(step.emitAsync));
			if ("fragment" in step) return runtime.fireFragmentHook(step.fragment, step.lifecycle).length;
			throw new Error("unknown step kind");
		});
	}
}
for (const testCase of rejectionCorpus.cases) {
	for (const sink of ["none", "record", "throw"]) {
		results.rejections[testCase.name + "|" + sink] = await run(testCase, sink, rejectionCorpus.manifest, "onUnhandledRejection", { fail: (message) => Promise.reject(new Error(message)) }, async (runtime, step) => {
			if ("execute" in step) return runtime.execute(step.execute).value;
			if ("executeAsync" in step) return (await runtime.executeAsync(step.executeAsync)).value;
			if ("invoke" in step) return runtime.invokeModExport(step.as, step.invoke, step.args ?? []);
			if ("load" in step) {
				const entry = step.load.module ? { script: "main.js", format: "module" } : "main.js";
				await runtime.loadModAsync({ xript: "0.10", name: step.load.name, version: "1.0.0", entry }, { fragmentSources: { "main.js": step.load.source } });
				return undefined;
			}
			throw new Error("unknown step kind");
		});
	}
}
process.stdout.write(JSON.stringify(results));
`;

function runChild() {
	const spec = (name) => fileURLToPath(new URL(`../../../spec/${name}`, import.meta.url));
	return new Promise((resolve, reject) => {
		execFile(
			process.execPath,
			["--experimental-vm-modules", "--input-type=module", "-e", CHILD, new URL("../dist/index.js", import.meta.url).href, spec("hook-error-tests.json"), spec("rejection-tests.json")],
			{ encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
			(error, stdout, stderr) => (error ? reject(new Error(`${error.message}\n${stderr}`)) : resolve(JSON.parse(stdout))),
		);
	});
}

function assertNotices(actual, expected, label, skip = []) {
	assert.equal(actual.length, expected.length, `${label}: ${JSON.stringify(actual.map((e) => [e.name, e.message]))}`);
	expected.forEach((want, i) => {
		const got = actual[i];
		assert.ok(got.stack === null || typeof got.stack === "string", `${label}: stack is a string or null`);
		for (const key of ["kind", "id", "phase", "mod", "name", "message", "stack"]) {
			if (key in want && !skip.includes(key)) assert.deepEqual(got[key], want[key], `${label}: notice ${i} ${key}`);
		}
		if ("messageContains" in want) assert.ok(got.message.includes(want.messageContains), `${label}: notice ${i} message "${got.message}"`);
	});
}

let observed;
before(async () => {
	observed = await runChild();
});

describe("hook error corpus (node)", () => {
	for (const testCase of corpus.cases) {
		for (const sink of SINKS) {
			it(`${testCase.name} [${sink} sink]`, () => {
				const steps = observed.hooks[`${testCase.name}|${sink}`];
				testCase.steps.forEach((step, index) => {
					const label = `step ${index} (${sink})`;
					const { actual, heard, failure } = steps[index];
					assert.equal(failure, null, label);
					if ("expect" in step) assert.deepEqual(actual, step.expect, label);
					if (sink === "record") assertNotices(heard, step.errors, label);
				});
			});
		}
	}
});

describe("unhandled rejection corpus (node)", () => {
	for (const testCase of rejections.cases) {
		for (const sink of SINKS) {
			it(`${testCase.name} [${sink} sink]`, () => {
				const steps = observed.rejections[`${testCase.name}|${sink}`];
				testCase.steps.forEach((step, index) => {
					const label = `step ${index} (${sink})`;
					const { actual, heard, failure } = steps[index];
					assert.equal(failure, null, label);
					if ("expect" in step) assert.deepEqual(actual, step.expect, label);
					if (sink === "record") {
						assertNotices(heard, step.rejections, label, ["mod"]);
						for (const notice of heard) assert.equal(notice.mod, null, `${label}: node reports no mod`);
					}
				});
			});
		}
	}
});
