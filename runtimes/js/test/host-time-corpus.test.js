import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { initXript, initXriptAsync } from "../dist/index.js";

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

async function runCase(factory, testCase) {
	const runtime = await factory.createRuntime(corpus.base, {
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
		runtime.dispose();
	}
}

describe("host time corpus (js, sync sandbox)", async () => {
	const factory = await initXript();
	for (const testCase of corpus.cases) {
		if (testCase.requires === "pending") continue;
		it(testCase.name, () => runCase(factory, testCase));
	}
});

describe("host time corpus (js, async sandbox)", async () => {
	const factory = await initXriptAsync();
	for (const testCase of corpus.cases) {
		it(testCase.name, () => runCase(factory, testCase));
	}
});
