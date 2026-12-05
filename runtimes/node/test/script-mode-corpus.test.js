import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createRuntime } from "../dist/index.js";

const corpus = JSON.parse(readFileSync(fileURLToPath(new URL("../../../spec/script-mode-tests.json", import.meta.url)), "utf8"));

const probeMod = { xript: "0.10", name: "mode-probe", version: "1.0.0", entry: "main.js" };

describe("script mode corpus", () => {
	for (const testCase of corpus.cases) {
		for (const path of corpus.paths) {
			it(`${testCase.name} (${path})`, () => {
				const runtime = createRuntime(corpus.manifest, { hostBindings: {} });
				try {
					if (path === "execute") runtime.execute(testCase.script);
					else runtime.loadMod(probeMod, { fragmentSources: { "main.js": testCase.script } });
					assert.deepEqual(runtime.execute("seen").value, testCase.expected);
				} finally {
					runtime.dispose();
				}
			});
		}
	}
});
