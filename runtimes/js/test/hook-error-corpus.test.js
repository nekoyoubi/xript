import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { initXript, initXriptAsync } from "../dist/index.js";

const load = (name) => JSON.parse(readFileSync(fileURLToPath(new URL(`../../../spec/${name}`, import.meta.url)), "utf8"));
const corpus = load("hook-error-tests.json");
const rejections = load("rejection-tests.json");

const normalize = (value) => (value === undefined ? null : JSON.parse(JSON.stringify(value)));
const SINKS = ["none", "record", "throw"];

function modManifest(mod) {
	const exports = Object.fromEntries((mod.exports ?? []).map((name) => [name, { description: name }]));
	const entry = mod.exports ? { script: "main.js", exports } : "main.js";
	return { xript: "0.10", name: mod.name, version: "1.0.0", entry, ...(mod.fills ? { fills: mod.fills } : {}) };
}

function assertErrors(actual, expected, label) {
	assert.equal(actual.length, expected.length, `${label}: ${JSON.stringify(actual.map((e) => [e.name, e.message]))}`);
	expected.forEach((want, i) => {
		const got = actual[i];
		assert.ok(got.stack === null || typeof got.stack === "string", `${label}: stack is a string or null`);
		for (const key of ["kind", "id", "phase", "mod", "name", "message", "stack"]) {
			if (key in want) assert.deepEqual(got[key], want[key], `${label}: error ${i} ${key}`);
		}
		if ("messageContains" in want) assert.ok(got.message.includes(want.messageContains), `${label}: error ${i} message "${got.message}"`);
	});
}

async function runCase(factory, testCase, loadAsync, sink) {
	const heard = [];
	const runtime = await factory.createRuntime(corpus.manifest, {
		hostBindings: { secret: () => "s3cret" },
		capabilities: [],
		console: { log() {}, warn() {}, error() {} },
		...(sink === "record" ? { onHookError: (error) => heard.push(error) } : {}),
		...(sink === "throw" ? { onHookError: () => { throw new Error("sink"); } } : {}),
	});
	try {
		if (testCase.host) runtime.execute(testCase.host);
		for (const mod of testCase.mods ?? []) {
			const sources = { "main.js": mod.source };
			if (loadAsync) await runtime.loadModAsync(modManifest(mod), { fragmentSources: sources });
			else runtime.loadMod(modManifest(mod), { fragmentSources: sources });
		}
		for (const [index, step] of testCase.steps.entries()) {
			const label = `step ${index} (${sink})`;
			heard.length = 0;
			const fireOptions = { ...(step.phase ? { phase: step.phase } : {}), ...("data" in step ? { data: step.data } : {}) };
			let actual;
			if ("fire" in step) actual = runtime.fireHook(step.fire, fireOptions);
			else if ("fireAsync" in step) actual = await runtime.fireHookAsync(step.fireAsync, fireOptions);
			else if ("emit" in step) actual = "payload" in step ? runtime.emit(step.emit, step.payload) : runtime.emit(step.emit);
			else if ("emitAsync" in step) actual = await ("payload" in step ? runtime.emitAsync(step.emitAsync, step.payload) : runtime.emitAsync(step.emitAsync));
			else if ("fragment" in step) runtime.fireFragmentHook(step.fragment, step.lifecycle);
			else assert.fail(`unknown step kind: ${label}`);
			if ("expect" in step) assert.deepEqual(normalize(actual), step.expect, label);
			if (sink === "record") assertErrors(heard, step.errors, label);
		}
	} finally {
		runtime.dispose();
	}
}

for (const [label, init, loadAsync] of [["sync", initXript, false], ["async", initXriptAsync, true]]) {
	describe(`hook error corpus (js, ${label})`, async () => {
		const factory = await init();
		for (const testCase of corpus.cases) {
			for (const sink of SINKS) {
				it(`${testCase.name} [${sink} sink]`, () => runCase(factory, testCase, loadAsync, sink));
			}
		}
	});
}

describe("unhandled rejection sink (js)", async () => {
	const factory = await initXript();

	it(`skips ${rejections.cases.length} rejection cases: ${rejections.skip.js}`, () => {
		assert.ok(rejections.skip.js.length > 0);
	});

	it("warns once at creation that the sink is never called", () => {
		const warnings = [];
		const runtime = factory.createRuntime(corpus.manifest, {
			hostBindings: { secret: () => "s3cret" },
			console: { log() {}, warn: (...args) => warnings.push(args.join(" ")), error() {} },
			onUnhandledRejection: () => assert.fail("never called"),
		});
		try {
			runtime.execute("Promise.reject(new Error('floating')); 1");
			assert.equal(warnings.filter((w) => w.includes("onUnhandledRejection")).length, 1);
		} finally {
			runtime.dispose();
		}
	});

	it("says nothing when the sink is not set", () => {
		const warnings = [];
		const runtime = factory.createRuntime(corpus.manifest, {
			hostBindings: { secret: () => "s3cret" },
			console: { log() {}, warn: (...args) => warnings.push(args.join(" ")), error() {} },
		});
		runtime.dispose();
		assert.equal(warnings.filter((w) => w.includes("onUnhandledRejection")).length, 0);
	});
});
