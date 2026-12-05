import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { childFrameFlags, frameActive } from "./support/async-context-frame.js";
import { createRuntime } from "../dist/index.js";

const distIndexUrl = new URL("../dist/index.js", import.meta.url).href;
const escapeCorpus = JSON.parse(readFileSync(fileURLToPath(new URL("../../../spec/escape-tests.json", import.meta.url)), "utf8"));
const hostTimeCorpus = JSON.parse(readFileSync(fileURLToPath(new URL("../../../spec/host-time-tests.json", import.meta.url)), "utf8"));

/**
 * Stopping a continuation aborts a process that has `async_hooks` active, and the test runner
 * enables them, so each runaway runs in a dedicated child with none. The child prints how each
 * call ended as JSON and exits zero only if the host survived every one.
 */
function inChild(runs) {
	const script = `
		const { createRuntime } = await import(${JSON.stringify(distIndexUrl)});
		const runs = ${JSON.stringify(runs)};
		const results = [];
		for (const run of runs) {
			const runtime = createRuntime(run.manifest, {
				budgetContinuations: true,
				countHostTime: run.countHostTime,
				hostBindings: { wait: (ms) => new Promise((resolve) => setTimeout(() => resolve(null), ms)) },
			});
			try {
				if (run.source !== undefined) {
					runtime.loadMod({ xript: "0.10", name: "timed", version: "1.0.0", entry: "main.js" }, { fragmentSources: { "main.js": run.source } });
					await runtime.invokeModExportAsync("timed", "go", []);
				} else {
					await runtime.executeAsync(run.script);
				}
				if (run.outlives) {
					await new Promise((resolve) => setTimeout(resolve, run.manifest.limits.timeout_ms + 300));
					results.push(runtime.execute("1 + 1").value === 2 ? "outlived" : "unusable");
				} else {
					results.push("finished");
				}
			} catch (error) {
				results.push(error && error.name === "ExecutionLimitError" ? "limit" : "threw:" + (error && error.name));
			} finally {
				runtime.dispose();
			}
		}
		process.stdout.write(JSON.stringify(results));
	`;
	const out = execFileSync(process.execPath, [...childFrameFlags, "--experimental-vm-modules", "--input-type=module", "-e", script], {
		encoding: "utf8",
		timeout: 60000,
	});
	return JSON.parse(out);
}

describe("budgetContinuations stops every runaway continuation (node, in a child process)", () => {
	it("stops the escape corpus's continuations", () => {
		const { manifest, cases } = escapeCorpus.continuations;
		const results = inChild(cases.map((entry) => ({ manifest, script: entry.script, outlives: entry.outlives === true })));
		results.forEach((result, index) => {
			const allowed = cases[index].outlives ? ["limit", "outlived"] : ["limit"];
			assert.ok(allowed.includes(result), `${cases[index].name}: ${result}`);
		});
	});

	it("stops the host time corpus's runaway continuation", () => {
		const cases = hostTimeCorpus.cases.filter((entry) => entry.continuation);
		assert.ok(cases.length > 0);
		const results = inChild(cases.map((entry) => ({ manifest: hostTimeCorpus.base, source: entry.source, countHostTime: entry.countHostTime })));
		assert.deepEqual(results, cases.map((entry) => entry.expect));
	});
});

describe("budgetContinuations without AsyncContextFrame", () => {
	it("is refused at creation rather than left to abort the process later", { skip: frameActive && "this process has AsyncContextFrame" }, () => {
		assert.throws(
			() => createRuntime({ xript: "0.11", name: "plain" }, { budgetContinuations: true }),
			/budgetContinuations needs AsyncContextFrame/,
		);
	});
});
