import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createRuntime } from "../dist/index.js";

const corpus = JSON.parse(
	readFileSync(fileURLToPath(new URL("../../../spec/marshal-out-tests.json", import.meta.url)), "utf8"),
);

describe("sandbox-to-host marshalling corpus", () => {
	for (const entry of corpus.cases) {
		it(entry.name, () => {
			const runtime = createRuntime(corpus.manifest, { hostBindings: {} });
			try {
				assert.deepEqual(runtime.execute(entry.script).value, entry.expected);
			} finally {
				runtime.dispose();
			}
		});
	}
});

const notices = corpus.notices;

function noticeBindings() {
	let held;
	return {
		sink: () => {},
		call: (fn) => {
			fn();
		},
		keep: (fn) => {
			held = fn;
		},
		giveBack: () => held,
		echo: (value) => value,
		lookalike: () => ({ $xriptCallback: "1:0:1:lookalike" }),
	};
}

describe("crossing notices corpus", () => {
	for (const testCase of notices.cases) {
		it(testCase.name, async () => {
			const warned = [];
			const runtime = createRuntime(notices.manifest, {
				hostBindings: noticeBindings(),
				console: { warn: (...args) => warned.push(args.join(" ")) },
			});
			try {
				if (testCase.exportReturns !== undefined) {
					const source = `xript.exports.register('make', function () { return ${testCase.exportReturns}; });`;
					runtime.loadMod(notices.mod, { fragmentSources: { [notices.mod.entry.script]: source } });
				}
				let last;
				for (const step of testCase.steps) {
					if ("execute" in step) last = (await runtime.execute(step.execute)).value;
					else if ("export" in step) await runtime.invokeExport(step.export, []);
					else if ("hook" in step) runtime.fireHook(step.hook);
					else if ("emit" in step) runtime.emit(step.emit);
				}
				assert.deepEqual(warned, testCase.notices);
				if ("result" in testCase) assert.deepEqual(last, testCase.result);
			} finally {
				runtime.dispose();
			}
		});
	}
});

const crossings = corpus.crossings;
const PATHS = ["execute", "export", "hook", "event", "argument"];

function assertPlainData(value, label, seen = new Set()) {
	assert.notEqual(typeof value, "function", `${label}: a function crossed`);
	if (value === null || typeof value !== "object" || seen.has(value)) return;
	seen.add(value);
	const proto = Object.getPrototypeOf(value);
	if (Array.isArray(value)) assert.equal(proto, Array.prototype, `${label}: an array kept a foreign prototype`);
	else assert.ok(proto === Object.prototype || proto === null, `${label}: an object kept a foreign prototype`);
	for (const key of Reflect.ownKeys(value)) {
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		assert.ok("value" in descriptor, `${label}: an accessor crossed at ${String(key)}`);
		assertPlainData(descriptor.value, label, seen);
	}
}

function readThroughPath(path, value) {
	const received = [];
	const runtime = createRuntime(crossings.manifest, { hostBindings: { sink: (...args) => void received.push(args) } });
	try {
		if (path === "execute") return runtime.execute(`(${value})`).value;
		if (path === "export") {
			const source = `xript.exports.register('make', function () { return (${value}); });`;
			runtime.loadMod(crossings.mod, { fragmentSources: { [crossings.mod.entry.script]: source } });
			return runtime.invokeExport("make", []);
		}
		if (path === "hook") {
			runtime.execute(`hooks.probe(function () { return (${value}); })`);
			return runtime.fireHook("probe")[0];
		}
		if (path === "event") {
			runtime.execute(`events.on('probed', function () { return (${value}); })`);
			return runtime.emit("probed")[0];
		}
		runtime.execute(`sink(${value})`);
		return received[0][0];
	} finally {
		runtime.dispose();
	}
}

describe("outbound crossings corpus", () => {
	for (const testCase of crossings.cases) {
		for (const path of testCase.paths ?? PATHS) {
			const label = `${testCase.name} (${path})`;
			it(label, () => {
				if (testCase.limit) {
					assert.throws(() => readThroughPath(path, testCase.value), (error) => error.name === "ExecutionLimitError", label);
					return;
				}
				const value = readThroughPath(path, testCase.value);
				assertPlainData(value, label);
				const read = JSON.parse(JSON.stringify(value));
				if (testCase.stack) {
					assert.equal(typeof read.stack, "string", `${label}: stack`);
					delete read.stack;
				}
				assert.deepEqual(read, testCase.expected, label);
			});
		}
	}
});
