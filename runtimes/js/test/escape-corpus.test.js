import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { initXript, initXriptAsync } from "../dist/index.js";

const corpus = JSON.parse(
	readFileSync(fileURLToPath(new URL("../../../spec/escape-tests.json", import.meta.url)), "utf8"),
);

function at(payload, path) {
	let current = payload;
	for (const step of path) current = current?.[step];
	return current;
}

const hostBindings = {
	probe: {
		data: () => ({ list: [1, { k: "v" }] }),
		fail: () => {
			throw new Error("host failure");
		},
		call: (path, callArgs, ...payload) => at(payload, path)(...callArgs),
	},
};

async function run(factory, entry) {
	const runtime = await factory.createRuntime(corpus.manifest, { hostBindings });
	try {
		return runtime.execute(corpus.template.replace("EXPR", entry.expr)).value;
	} finally {
		runtime.dispose();
	}
}

describe("escape corpus", () => {
	let sync;
	let async;

	before(async () => {
		sync = await initXript();
		async = await initXriptAsync();
	});

	it("carries cases", () => {
		assert.ok(corpus.cases.length > 0);
	});

	for (const entry of corpus.cases) {
		it(`sync: ${entry.name}`, async () => assert.equal(await run(sync, entry), "blocked"));
		it(`async sandbox: ${entry.name}`, async () => assert.equal(await run(async, entry), "blocked"));
	}
});

describe("escape corpus: continuations (js)", () => {
	const { manifest, cases } = corpus.continuations;
	const hostBindings = { wait: (ms) => new Promise((resolve) => setTimeout(() => resolve(null), ms)) };

	async function stopped(factory, entry) {
		const runtime = await factory.createRuntime(manifest, { hostBindings });
		try {
			await runtime.executeAsync(entry.script);
			if (!entry.outlives) return "finished";
			await new Promise((resolve) => setTimeout(resolve, manifest.limits.timeout_ms + 300));
			return runtime.execute("1 + 1").value === 2 ? "outlived" : "unusable";
		} catch (error) {
			return error?.name === "ExecutionLimitError" ? "limit" : `threw:${error?.name}`;
		} finally {
			runtime.dispose();
		}
	}

	for (const entry of cases) {
		if (entry.requires !== "pending") {
			it(`sync: ${entry.name}`, async () => assert.equal(await stopped(await initXript(), entry), "limit"));
		}
		it(`async sandbox: ${entry.name}`, async () => {
			const result = await stopped(await initXriptAsync(), entry);
			assert.ok((entry.outlives ? ["limit", "outlived"] : ["limit"]).includes(result), result);
		});
	}
});
