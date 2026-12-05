import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { initXript, initXriptAsync } from "../dist/index.js";

const corpus = JSON.parse(
	readFileSync(fileURLToPath(new URL("../../../spec/marshal-tests.json", import.meta.url)), "utf8"),
);

const manifest = {
	xript: "0.1",
	name: "marshal-probe",
	bindings: { value: { description: "Returns the case's host value." } },
};

const script = (probe) => `(function () { var v = value(); return (${probe}); })()`;

describe("marshal corpus", () => {
	let xript;
	let xriptAsync;
	before(async () => {
		xript = await initXript();
		xriptAsync = await initXriptAsync();
	});

	for (const testCase of corpus.cases) {
		it(testCase.description, () => {
			const runtime = xript.createRuntime(manifest, {
				hostBindings: { value: () => JSON.parse(testCase.hostValue) },
			});
			try {
				assert.equal(runtime.execute(script(testCase.probe)).value, testCase.expected);
			} finally {
				runtime.dispose();
			}
		});

		it(`${testCase.description} (async sandbox)`, async () => {
			const runtime = await xriptAsync.createRuntime(manifest, {
				hostBindings: { value: () => JSON.parse(testCase.hostValue) },
			});
			try {
				const result = await runtime.execute(script(testCase.probe));
				assert.equal(result.value, testCase.expected);
			} finally {
				runtime.dispose();
			}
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

const FUNCTION_NOTICE = "xript: a function returned from binding 'value' could not be delivered and arrived as undefined";
const crossedAs = (type, extra = "") =>
	`xript: a ${type} returned from binding 'value' crossed as a plain object${extra} (only plain objects, arrays and primitives cross)`;

const ANSWER_CASES = [
	["a host function arrives as undefined", () => () => 1, "undefined", FUNCTION_NOTICE],
	["a host function nested in an object arrives as undefined", () => ({ f: () => 1, n: 1 }), 'object:{"n":1}:undefined:undefined', FUNCTION_NOTICE],
	["a class instance arrives without its methods", () => new Box(), 'object:{"w":2}:undefined:undefined', crossedAs("Box", " without its methods")],
	["a host Map arrives as a plain object", () => new Map([["k", 1]]), "object:{}:undefined:undefined", crossedAs("Map")],
	["a host Date arrives as a plain object", () => new Date(0), "object:{}:undefined:undefined", crossedAs("Date")],
	["an instance with nothing on its prototype loses nothing", () => new (class Plain { constructor() { this.a = 1; } })(), 'object:{"a":1}:undefined:undefined', null],
];

for (const [variant, init] of [["sync", initXript], ["async", initXriptAsync]]) {
	describe(`a binding answer that loses something says so once (${variant} sandbox)`, () => {
		let xript;
		before(async () => {
			xript = await init();
		});

		for (const [name, make, expected, notice] of ANSWER_CASES) {
			it(name, async () => {
				const warned = [];
				const runtime = await xript.createRuntime(manifest, {
					hostBindings: { value: make },
					console: { warn: (...args) => warned.push(args.join(" ")) },
				});
				try {
					assert.equal((await runtime.execute(ANSWERED)).value, expected);
					await runtime.execute(ANSWERED);
					assert.deepEqual(warned, notice ? [notice] : []);
				} finally {
					runtime.dispose();
				}
			});
		}
	});
}
