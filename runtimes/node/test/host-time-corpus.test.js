import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createRuntime } from "../dist/index.js";

const corpus = JSON.parse(readFileSync(fileURLToPath(new URL("../../../spec/host-time-tests.json", import.meta.url)), "utf8"));

function busy(ms) {
	const until = Date.now() + ms;
	while (Date.now() < until);
}

async function outcome(run) {
	try {
		return { value: await run() };
	} catch (error) {
		if (error?.name === "ExecutionLimitError") return "limit";
		throw error;
	}
}

function runnable(testCase) {
	if (testCase.sync && testCase.countHostTime === false) return false;
	if (testCase.continuation) return false;
	if (testCase.requires === "pending" && testCase.countHostTime !== false && testCase.expect === "limit") return false;
	return true;
}

async function runCase(testCase) {
	const runtime = createRuntime(corpus.base, {
		countHostTime: testCase.countHostTime,
		hostBindings: {
			work: (ms) => {
				busy(ms);
				return null;
			},
			call: (fn) => fn(),
			settle: (retained) => retained.call(),
			wait: (ms) => new Promise((resolve) => setTimeout(() => resolve(null), ms)),
		},
	});
	try {
		const actual = testCase.script !== undefined
			? await outcome(() => runtime.execute(testCase.script).value)
			: await outcome(async () => {
				const sources = { fragmentSources: { "main.js": testCase.source } };
				if (testCase.module) {
					await runtime.loadModAsync({ xript: "0.10", name: "timed", version: "1.0.0", entry: { script: "main.js", format: "module" } }, sources);
				} else {
					runtime.loadMod({ xript: "0.10", name: "timed", version: "1.0.0", entry: "main.js" }, sources);
				}
				return runtime.invokeModExportAsync("timed", "go", []);
			});
		assert.deepEqual(actual, testCase.expect);
	} finally {
		runtime.dispose?.();
	}
}

describe("host time corpus (node)", () => {
	for (const testCase of corpus.cases) {
		if (!runnable(testCase)) continue;
		it(testCase.name, () => runCase(testCase));
	}
});
