import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { initXript, initXriptAsync } from "../dist/index.js";

const corpus = JSON.parse(readFileSync(fileURLToPath(new URL("../../../spec/globals-tests.json", import.meta.url)), "utf8"));

const hostBindings = { probe: { ping: () => "pong" } };

for (const [label, init] of [["sync", initXript], ["asyncify", initXriptAsync]]) {
	describe(`globals corpus (${label} sandbox)`, () => {
		let xript;
		before(async () => {
			xript = await init();
		});

		const withRuntime = async (body) => {
			const runtime = await xript.createRuntime(corpus.manifest, { hostBindings });
			try {
				await body(runtime);
			} finally {
				runtime.dispose();
			}
		};

		it("has every promised global, none of the absent ones, and nothing undecided", async () => {
			await withRuntime(async (runtime) => {
				const own = runtime.execute("Object.getOwnPropertyNames(globalThis)").value;
				for (const name of corpus.present) assert.ok(own.includes(name), `missing ${name}`);
				for (const name of corpus.absent) {
					assert.ok(!own.includes(name), `unexpected ${name}`);
					assert.equal(runtime.execute(`typeof ${name}`).value, "undefined", `typeof ${name}`);
				}
				const decided = new Set([...corpus.present, ...corpus.engineDependent]);
				assert.deepEqual(own.filter((name) => !decided.has(name)), []);
			});
		});

		for (const testCase of corpus.cases) {
			it(testCase.name, async () => {
				await withRuntime(async (runtime) => {
					assert.deepEqual(runtime.execute(testCase.script).value, testCase.expected);
				});
			});
		}

		for (const testCase of corpus.asyncCases) {
			it(`async: ${testCase.name}`, async () => {
				await withRuntime(async (runtime) => {
					assert.deepEqual((await runtime.executeAsync(testCase.body)).value, testCase.expected);
				});
			});
		}
	});
}
