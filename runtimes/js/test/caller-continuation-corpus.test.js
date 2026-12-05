import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { initXript, initXriptAsync, withCaller } from "../dist/index.js";

const corpus = JSON.parse(readFileSync(fileURLToPath(new URL("../../../spec/caller-continuation-tests.json", import.meta.url)), "utf8"));

const turn = () => new Promise((resolve) => setImmediate(resolve));

async function runCase(factory, testCase, pendingCapable) {
	const log = [];
	const held = [];
	const runtime = await factory.createRuntime(corpus.base, {
		capabilities: testCase.capabilities ?? [],
		hostBindings: {
			who: withCaller((info, tag) => {
				log.push(`${tag}=${info.modId}`);
				return null;
			}),
			later: () => new Promise((resolve) => held.push(resolve)),
		},
	});
	try {
		for (const mod of testCase.mods) {
			runtime.loadMod({ xript: "0.10", name: mod.name, version: "1.0.0", entry: "main.js" }, { fragmentSources: { "main.js": mod.source } });
			await turn();
		}
		for (const [index, step] of testCase.steps.entries()) {
			const label = `step ${index}: ${JSON.stringify(step)}`;
			if ("invoke" in step) {
				if (pendingCapable) await runtime.invokeModExportAsync(step.invoke, step.export, []);
				else runtime.invokeModExport(step.invoke, step.export, []);
			} else if ("emit" in step) {
				runtime.emit(step.emit);
			} else if ("fire" in step) {
				runtime.fireHook(step.fire);
			} else if ("settle" in step) {
				for (const resolve of held.splice(0)) resolve(null);
			} else if ("expect" in step) {
				const actual = step.unordered ? [...log].sort() : [...log];
				const expected = step.unordered ? [...step.expect].sort() : step.expect;
				assert.deepEqual(actual, expected, label);
				log.length = 0;
			} else {
				assert.fail(`unknown step kind: ${label}`);
			}
			await turn();
		}
	} finally {
		runtime.dispose();
	}
}

function runnable(testCase, pendingCapable) {
	if (testCase.requires === "pending") return pendingCapable;
	return testCase.requires === undefined || testCase.requires === "drain";
}

describe("caller continuation corpus (js, sync sandbox)", async () => {
	const factory = await initXript();
	for (const testCase of corpus.cases) {
		if (!runnable(testCase, false)) continue;
		it(testCase.name, () => runCase(factory, testCase, false));
	}
});

describe("caller continuation corpus (js, async sandbox)", async () => {
	const factory = await initXriptAsync();
	for (const testCase of corpus.cases) {
		if (!runnable(testCase, true)) continue;
		it(testCase.name, () => runCase(factory, testCase, true));
	}
});
