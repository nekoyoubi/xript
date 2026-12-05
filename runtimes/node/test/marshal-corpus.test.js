import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createRuntime } from "../dist/index.js";

const corpus = JSON.parse(
	readFileSync(fileURLToPath(new URL("../../../spec/marshal-tests.json", import.meta.url)), "utf8"),
);

const manifest = {
	xript: "0.1",
	name: "marshal-probe",
	bindings: { value: { description: "Returns the case's host value." } },
};

describe("marshal corpus", () => {
	for (const testCase of corpus.cases) {
		it(testCase.description, () => {
			const runtime = createRuntime(manifest, {
				hostBindings: { value: () => JSON.parse(testCase.hostValue) },
			});
			const result = runtime.execute(`(function () { var v = value(); return (${testCase.probe}); })()`);
			assert.equal(result.value, testCase.expected);
		});
	}
});

const ANSWERED =
	"(function () { var v = value(); var s = typeof v; if (v && typeof v === 'object') s += ':' + JSON.stringify(v) + ':' + typeof v.area + ':' + typeof v.has; return s; })()";

class Box {
	constructor() {
		this.w = 2;
	}
	area() {
		return this.w;
	}
}

const crossedAs = (type, extra = "") =>
	`xript: a ${type} returned from binding 'value' crossed as a plain object${extra} (only plain objects, arrays and primitives cross)`;

describe("a binding answer that loses something says so once", () => {
	const cases = [
		["a host function arrives callable and loses nothing", () => () => 1, "function", null],
		["a class instance arrives without its methods", () => new Box(), 'object:{"w":2}:undefined:undefined', crossedAs("Box", " without its methods")],
		["a host Map arrives as a Map and loses nothing", () => new Map([["k", 1]]), "object:{}:undefined:function", null],
		["a WeakMap arrives as a plain object", () => new WeakMap(), "object:{}:undefined:undefined", crossedAs("WeakMap")],
		["an instance with nothing on its prototype loses nothing", () => new (class Plain { constructor() { this.a = 1; } })(), 'object:{"a":1}:undefined:undefined', null],
	];

	for (const [name, make, expected, notice] of cases) {
		it(name, () => {
			const warned = [];
			const runtime = createRuntime(manifest, {
				hostBindings: { value: make },
				console: { warn: (...args) => warned.push(args.join(" ")) },
			});
			try {
				assert.equal(runtime.execute(ANSWERED).value, expected);
				runtime.execute(ANSWERED);
				assert.deepEqual(warned, notice ? [notice] : []);
			} finally {
				runtime.dispose();
			}
		});
	}
});
