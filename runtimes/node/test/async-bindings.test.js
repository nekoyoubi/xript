import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createRuntime } from "../dist/index.js";
import { frameActive, frameSkipReason } from "./support/async-context-frame.js";

const asyncManifest = {
	xript: "0.1",
	name: "async-binding-app",
	bindings: {
		fetchThing: { async: true, params: [], returns: "object" },
	},
};

describe("async bindings on the node sandbox", () => {
	it("hands the script a real promise rather than flattening it to {}", async () => {
		const runtime = createRuntime(asyncManifest, {
			hostBindings: { fetchThing: async () => ({ ok: true }) },
		});

		const result = runtime.execute("fetchThing()");
		assert.equal(typeof result.value.then, "function");
		assert.deepEqual(await result.value, { ok: true });
		runtime.dispose();
	});

	it("awaits the value under executeAsync", async () => {
		const runtime = createRuntime(asyncManifest, {
			hostBindings: { fetchThing: async () => ({ ok: true }) },
		});

		const result = await runtime.executeAsync("return await fetchThing();");
		assert.deepEqual(result.value, { ok: true });
		runtime.dispose();
	});

	it("hands back a real promise even when async: true is omitted", async () => {
		const runtime = createRuntime(
			{ xript: "0.1", name: "undeclared", bindings: { fetchThing: { params: [], returns: "object" } } },
			{ hostBindings: { fetchThing: () => Promise.resolve({ ok: true }) } },
		);

		const result = runtime.execute("fetchThing()");
		assert.equal(typeof result.value.then, "function");
		assert.deepEqual(await result.value, { ok: true });
		runtime.dispose();
	});
});

describe("async fires waiting on async bindings", () => {
	const fireManifest = {
		xript: "0.1",
		name: "fire-wait-app",
		bindings: { later: { async: true, params: [], returns: "string" } },
		hooks: { tick: { description: "A tick." } },
		events: [{ id: "ping", description: "A ping." }],
	};

	const settleAfter = {
		timer: (resolve) => setTimeout(() => resolve("done"), 20),
		immediate: (resolve) => setImmediate(() => resolve("done")),
		"two immediates": (resolve) => setImmediate(() => setImmediate(() => resolve("done"))),
	};
	for (const budgetContinuations of [false, true]) for (const [timing, schedule] of Object.entries(settleAfter)) {
		it(`awaits a handler waiting on an async binding and gives up only on a promise that can never settle (budgetContinuations: ${budgetContinuations}, ${timing})`, { skip: budgetContinuations && !frameActive && frameSkipReason }, async () => {
			const errors = [];
			const runtime = createRuntime(fireManifest, {
				hostBindings: { later: () => new Promise(schedule) },
				onHookError: (error) => errors.push(error),
				budgetContinuations,
			});
			runtime.execute(
				"hooks.tick(async function () { return await later(); }); " +
					"hooks.tick(async function () { await later(); return new Promise(function () {}); }); " +
					"events.on('ping', async function () { return 'p:' + await later(); });",
			);
			assert.deepEqual(await runtime.fireHookAsync("tick"), ["done", undefined]);
			assert.deepEqual(errors.map((error) => [error.kind, error.name]), [["hook", "AsyncHandlerError"]]);
			assert.deepEqual(await runtime.emitAsync("ping"), ["p:done"]);
			runtime.dispose();
		});
	}
});
