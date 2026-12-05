import vm from "node:vm";
import { types as utilTypes } from "node:util";
import { copiedObjectLoss, type InboundLoss } from "./crossing-notices.js";
import { BindingError, CrossingRefusal, MAX_CROSSING_DEPTH, TOO_DEEP_MESSAGE } from "./errors.js";

/**
 * Names the built-in a value is when its contents live in internal slots rather than its own
 * properties: `Map`, `Set`, `WeakMap`, `WeakSet`, `WeakRef`, `Promise`, `RegExp`, `ArrayBuffer`,
 * `SharedArrayBuffer`, `DataView`, or a typed array. Anything else answers `null`. Each check is a
 * native brand check that runs no script code. The text is the one every runtime evaluates.
 */
const LOST_TYPE_SOURCE = `var lostType = (function () {
		var apply = Reflect.apply;
		var describe = Object.getOwnPropertyDescriptor;
		function getter(proto, key) {
			var descriptor = describe(proto, key);
			return descriptor === undefined ? undefined : descriptor.get;
		}
		var brands = [];
		function brand(name, check) {
			if (typeof check === "function") brands[brands.length] = [name, check];
		}
		brand("Map", Map.prototype.has);
		brand("Set", Set.prototype.has);
		brand("WeakMap", WeakMap.prototype.has);
		brand("WeakSet", WeakSet.prototype.has);
		if (typeof WeakRef === "function") brand("WeakRef", WeakRef.prototype.deref);
		brand("ArrayBuffer", getter(ArrayBuffer.prototype, "byteLength"));
		if (typeof SharedArrayBuffer === "function") brand("SharedArrayBuffer", getter(SharedArrayBuffer.prototype, "byteLength"));
		brand("DataView", getter(DataView.prototype, "byteLength"));
		brand("RegExp", getter(RegExp.prototype, "source"));
		var typedName = getter(Object.getPrototypeOf(Uint8Array.prototype), Symbol.toStringTag);
		var PromiseProto = Promise.prototype;
		return function (value, proto) {
			if (proto === PromiseProto) return "Promise";
			var name = apply(typedName, value, []);
			if (typeof name === "string") return name;
			for (var i = 0; i < brands.length; i++) {
				try {
					apply(brands[i][1], value, []);
					return brands[i][0];
				} catch (error) {}
			}
			return null;
		};
	})();`;

/** How a value leaving the sandbox is read for the host. */
export interface HostReadOptions {
	/** Copies `name`, `message`, and `stack` onto a top-level object that lacks them, as canon does for results. */
	copyNamed?: boolean;
	/**
	 * Receives each script function inside the value with its path, and returns what stands in
	 * for it. Without it a function carries no data: null at the top level and as an array
	 * element, omitted as an object property.
	 */
	onFunction?: (fn: (...args: unknown[]) => unknown, path: (string | number)[]) => unknown;
	/** Where the value sits, for `onFunction`'s paths. */
	path?: (string | number)[];
	/** Receives the first built-in in the value that crossed as a plain object. */
	onLost?: (type: string) => void;
	/** Reads the value directly, for a read already running inside a script call's budget. */
	inCall?: boolean;
}

/**
 * Context-side helpers, evaluated once inside the sandbox realm. Everything a value needs in
 * order to be re-created in that realm (objects, arrays, errors, promises, wrappers around host
 * functions) is built by these, so it carries the context's prototypes and the context's
 * `Function`, which refuses to compile strings.
 */
const REALM_SOURCE = `"use strict";
(function () {
	var defineProperty = Object.defineProperty;
	var freeze = Object.freeze;
	var setPrototypeOf = Object.setPrototypeOf;
	var getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
	var hasOwn = Object.prototype.hasOwnProperty;
	var apply = Reflect.apply;
	var ErrorCtor = Error;
	var StringOf = String;
	var DateCtor = Date;
	var RegExpCtor = RegExp;
	var MapCtor = Map;
	var SetCtor = Set;
	var PromiseCtor = Promise;
	var BufferCtor = ArrayBuffer;
	var BytesCtor = Uint8Array;
	var mapSet = Map.prototype.set;
	var setAdd = Set.prototype.add;
	var bytesSet = Object.getPrototypeOf(Uint8Array.prototype).set;
	var errorCtors = {
		Error: Error, TypeError: TypeError, RangeError: RangeError, SyntaxError: SyntaxError,
		ReferenceError: ReferenceError, EvalError: EvalError, URIError: URIError,
	};
	var viewCtors = {
		DataView: DataView, Int8Array: Int8Array, Uint8Array: Uint8Array, Uint8ClampedArray: Uint8ClampedArray,
		Int16Array: Int16Array, Uint16Array: Uint16Array, Int32Array: Int32Array, Uint32Array: Uint32Array,
		Float32Array: Float32Array, Float64Array: Float64Array,
		BigInt64Array: typeof BigInt64Array === "function" ? BigInt64Array : undefined,
		BigUint64Array: typeof BigUint64Array === "function" ? BigUint64Array : undefined,
	};
	function owned(table, key) {
		return apply(hasOwn, table, [key]) ? table[key] : undefined;
	}
	function ownDescriptor(target, key) {
		var descriptor = getOwnPropertyDescriptor(target, key);
		if (descriptor) setPrototypeOf(descriptor, null);
		return descriptor;
	}
	function isForeign(value) {
		return value !== null && (typeof value === "object" || typeof value === "function") && !(value instanceof Object);
	}
	function sanitize(error) {
		if (!isForeign(error)) return error;
		var message = "";
		try { message = StringOf(error.message); } catch (e) {}
		return new ErrorCtor(message);
	}
	var create = Object.create;
	var isArray = Array.isArray;
	var keysOf = Object.keys;
	var protoOf = Object.getPrototypeOf;
	var ObjectProto = Object.prototype;
	var ArrayProto = Array.prototype;
	var FunctionProto = protoOf(function () {});
	var reflectGet = Reflect.get;
	var floor = Math.floor;
	var numberValue = Number.prototype.valueOf;
	var stringValue = String.prototype.valueOf;
	var booleanValue = Boolean.prototype.valueOf;
	var bigintValue = typeof BigInt === "function" ? BigInt.prototype.valueOf : null;
	var promiseThen = PromiseCtor.prototype.then;
	var reflectDefine = Reflect.defineProperty;
	var reflectDelete = Reflect.deleteProperty;
	function subscribe(promise, onFulfilled, onRejected) {
		var own = ownDescriptor(promise, "constructor");
		var shadowed = reflectDefine(promise, "constructor", { __proto__: null, value: undefined, writable: true, enumerable: false, configurable: true });
		try {
			apply(promiseThen, promise, [onFulfilled, onRejected]);
		} finally {
			if (shadowed) {
				if (own) reflectDefine(promise, "constructor", own);
				else reflectDelete(promise, "constructor");
			}
		}
	}
	var NAMED = ["name", "message", "stack"];
	var MAX_LENGTH = 9007199254740991;
	var OMIT = create(null);
	var DEEP = create(null);
	${LOST_TYPE_SOURCE}
	function holds(valueOf, value) {
		try {
			apply(valueOf, value, []);
			return true;
		} catch (e) {
			return false;
		}
	}
	function unwrap(value) {
		var proto = protoOf(value);
		if (proto === ObjectProto || proto === ArrayProto || proto === null) return value;
		if (holds(numberValue, value)) return apply(numberValue, value, []);
		if (holds(stringValue, value)) return apply(stringValue, value, []);
		if (holds(booleanValue, value)) return apply(booleanValue, value, []);
		if (bigintValue !== null && holds(bigintValue, value)) return apply(bigintValue, value, []);
		return value;
	}
	function isSharedProto(target) {
		return target === ObjectProto || target === ArrayProto || target === FunctionProto;
	}
	function sharedHolds(key) {
		return getOwnPropertyDescriptor(ObjectProto, key) !== undefined || getOwnPropertyDescriptor(ArrayProto, key) !== undefined
			|| (key !== "name" && getOwnPropertyDescriptor(FunctionProto, key) !== undefined);
	}
	function readUnshared(value, key) {
		if (!sharedHolds(key)) return value[key];
		var target = typeof value === "object" || typeof value === "function" ? value : protoOf(value);
		for (; target !== null && !isSharedProto(target); target = protoOf(target)) {
			if (getOwnPropertyDescriptor(target, key) !== undefined) return reflectGet(target, key, value);
		}
		return undefined;
	}
	function prepare(key, value) {
		if (value === null || (typeof value !== "object" && typeof value !== "function" && typeof value !== "bigint")) return value;
		var toJSON = readUnshared(value, "toJSON");
		if (typeof toJSON === "function") {
			try {
				value = apply(toJSON, value, [typeof key === "number" ? StringOf(key) : key]);
			} catch (e) {
				return typeof value === "object" ? unwrap(value) : value;
			}
			if (value === null || typeof value !== "object") return value;
		} else if (typeof value !== "object") {
			return value;
		}
		return unwrap(value);
	}
	function toLength(value) {
		var length = +value;
		if (!(length > 0)) return 0;
		length = floor(length);
		return length > MAX_LENGTH ? MAX_LENGTH : length;
	}
	function snapshot(value, copyNamed, functionsCross, ops, maxDepth) {
		var sources = create(null);
		var outputs = create(null);
		var keys = create(null);
		var lost = null;
		function noteLost(item) {
			if (lost !== null) return;
			var proto = protoOf(item);
			if (proto === ObjectProto || proto === ArrayProto || proto === null) return;
			lost = lostType(item, proto);
		}
		function visit(key, raw, place, depth) {
			var item = prepare(key, raw);
			var kind = typeof item;
			if (kind === "symbol") return place === 1 ? null : place === 2 ? OMIT : undefined;
			if (kind === "function") {
				if (functionsCross) return ops.fn(item, keys, depth);
				return place === 2 ? OMIT : null;
			}
			if (item === null || kind !== "object") return item;
			for (var at = 0; at < depth; at++) {
				if (sources[at] === item) return outputs[at];
			}
			if (depth >= maxDepth) throw DEEP;
			var array = isArray(item);
			if (!array) noteLost(item);
			var out = array ? ops.array() : ops.object();
			sources[depth] = item;
			outputs[depth] = out;
			var child;
			if (array) {
				var length = toLength(item.length);
				for (var i = 0; i < length; i++) {
					keys[depth] = i;
					child = visit(i, item[i], 1, depth + 1);
					ops.put(out, i, child === OMIT ? null : child);
				}
			} else {
				var names = keysOf(item);
				var emitted = depth === 0 && copyNamed ? create(null) : null;
				for (var k = 0; k < names.length; k++) {
					keys[depth] = names[k];
					child = visit(names[k], item[names[k]], 2, depth + 1);
					if (child === OMIT) continue;
					ops.put(out, names[k], child);
					if (emitted !== null) emitted[names[k]] = true;
				}
				if (emitted !== null) {
					for (var n = 0; n < 3; n++) {
						var name = NAMED[n];
						if (emitted[name] === true) continue;
						var named;
						try {
							named = readUnshared(value, name);
						} catch (e) {
							continue;
						}
						if (named === undefined) continue;
						try {
							keys[0] = name;
							child = visit(name, named, 2, 1);
							if (child !== OMIT) ops.put(out, name, child);
						} catch (e) {
							if (e === DEEP) throw e;
						}
					}
				}
			}
			sources[depth] = undefined;
			return out;
		}
		var result = visit("", value, 0, 0);
		if (lost !== null) ops.lost(lost);
		return result;
	}
	return {
		snapshot: snapshot,
		DEEP: DEEP,
		then: subscribe,
		Function: Function,
		Object: Object,
		Promise: PromiseCtor,
		object: function () { return {}; },
		array: function () { return []; },
		define: function (target, key, value) {
			defineProperty(target, key, { __proto__: null, value: value, writable: true, enumerable: true, configurable: true });
		},
		accessor: function (target, key, get, set) {
			defineProperty(target, key, { __proto__: null, get: get, set: set, enumerable: true, configurable: false });
		},
		freeze: function (target) { return freeze(target); },
		date: function (time) { return new DateCtor(time); },
		regexp: function (source, flags) { return new RegExpCtor(source, flags); },
		map: function () { return new MapCtor(); },
		mapSet: function (map, key, value) { apply(mapSet, map, [key, value]); },
		set: function () { return new SetCtor(); },
		setAdd: function (set, value) { apply(setAdd, set, [value]); },
		typed: function (kind, bytes) {
			var buffer = new BufferCtor(bytes.length);
			apply(bytesSet, new BytesCtor(buffer), [bytes]);
			if (kind === "ArrayBuffer") return buffer;
			var ctor = owned(viewCtors, kind) || BytesCtor;
			return new ctor(buffer);
		},
		promise: function (executor) { return new PromiseCtor(executor); },
		error: function (kind, ctorName, message) {
			var ctor = owned(errorCtors, ctorName) || ErrorCtor;
			var error = new ctor(message);
			var found = ownDescriptor(globalThis, kind);
			var custom = found && !found.configurable && !found.writable ? found.value : undefined;
			if (typeof custom === "function" && custom.prototype instanceof ErrorCtor) setPrototypeOf(error, custom.prototype);
			if (kind !== ctorName) defineProperty(error, "name", { __proto__: null, value: kind, writable: true, enumerable: false, configurable: true });
			return error;
		},
		wrap: function (invoke, name) {
			var wrapped = function () {
				var outcome;
				try {
					outcome = invoke(this, arguments);
				} catch (error) {
					throw sanitize(error);
				}
				if (outcome[0]) return outcome[1];
				throw outcome[1];
			};
			defineProperty(wrapped, "name", { __proto__: null, value: name, configurable: true });
			return wrapped;
		},
	};
})()`;

interface RealmHelpers {
	Function: FunctionConstructor;
	Object: ObjectConstructor;
	Promise: PromiseConstructor;
	object(): Record<string, unknown>;
	array(): unknown[];
	define(target: object, key: string, value: unknown): void;
	accessor(target: object, key: string, get: unknown, set: unknown): void;
	freeze<T>(target: T): T;
	date(time: number): Date;
	regexp(source: string, flags: string): RegExp;
	map(): Map<unknown, unknown>;
	mapSet(map: Map<unknown, unknown>, key: unknown, value: unknown): void;
	set(): Set<unknown>;
	setAdd(set: Set<unknown>, value: unknown): void;
	typed(kind: string, bytes: Uint8Array): unknown;
	promise(executor: (resolve: (v: unknown) => void, reject: (e: unknown) => void) => void): Promise<unknown>;
	error(kind: string, ctorName: string, message: string): Error;
	wrap(invoke: (self: unknown, args: ArrayLike<unknown>) => [boolean, unknown], name: string): (...args: unknown[]) => unknown;
	snapshot(value: object, copyNamed: boolean, functionsCross: boolean, ops: SnapshotOps, maxDepth: number): unknown;
	DEEP: object;
	then(promise: unknown, onFulfilled: (value: unknown) => void, onRejected: (reason: unknown) => void): void;
}

interface SnapshotOps {
	object(): Record<string, unknown>;
	array(): unknown[];
	put(target: object, key: string | number, value: unknown): void;
	fn(fn: (...args: unknown[]) => unknown, keys: Record<number, string | number>, depth: number): unknown;
	lost(type: string): void;
}

function put(target: object, key: string | number, value: unknown): void {
	Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

/**
 * A host-side placeholder for an accessor binding. Where one sits in a value crossing into the
 * sandbox, the context-realm copy gets a live accessor property in its place, whose getter and
 * setter wrap these host functions, instead of a snapshot of a value.
 */
export class LiveAccessor {
	constructor(
		readonly get: () => unknown,
		readonly set: (value: unknown) => void,
	) {}
}

const BUILTIN_ERRORS = new Set(["Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError", "EvalError", "URIError"]);

/**
 * Re-creates host values in a `vm` context's realm. A `vm` context shares the host's engine,
 * so a host-realm object handed to a script is a step from the host's `Function` (through
 * `.constructor`), and the context's `codeGeneration` setting governs only the context's own
 * `Function`. Every value crossing host to sandbox therefore goes through `toContext`: data is
 * copied into context-realm objects, errors become context-realm errors, promises become
 * context-realm promises, and host functions become context-realm wrappers whose arguments
 * stay as the script passed them and whose results and throws are re-created in turn.
 */
export class RealmBridge {
	private readonly helpers: RealmHelpers;
	private readonly wrappers = new WeakMap<object, unknown>();

	/**
	 * Maps a retained-callback handle crossing in back to the script function it stands for,
	 * returning `undefined` for anything that is not a handle (and throwing for one that may not
	 * cross here). Every other value is re-created by the ordinary rules.
	 */
	resolveRetained?: (value: object) => unknown;

	/**
	 * Maps a callback proxy crossing back in to the script function it stands for (or to
	 * `undefined` once its call is over), returning null for any other function.
	 */
	resolveScoped?: (fn: object) => { value: unknown } | null;

	/**
	 * Called whenever settling a promise across the boundary queues work on the context's own
	 * job queue: a host promise settling its sandbox copy, or the host reacting to a sandbox
	 * promise. The sandbox runs that queue in response, since nothing else would.
	 */
	queuedJobs?: () => void;

	private onLoss: ((loss: InboundLoss) => void) | null = null;

	constructor(context: vm.Context) {
		this.helpers = vm.runInContext(REALM_SOURCE, context, { filename: "xript-realm.js" }) as RealmHelpers;
	}

	/** `toContext`, handing `onLoss` each function and object that arrives as less than it was. */
	toContextNoting(value: unknown, onLoss: (loss: InboundLoss) => void): unknown {
		const outer = this.onLoss;
		this.onLoss = onLoss;
		try {
			return this.toContext(value);
		} finally {
			this.onLoss = outer;
		}
	}

	/** Whether `value` already belongs to the context realm. */
	private isContextValue(value: object): boolean {
		return typeof value === "function" ? value instanceof this.helpers.Function : value instanceof this.helpers.Object;
	}

	toContext(value: unknown, seen: Map<object, unknown> = new Map(), depth = 0): unknown {
		if (value === null || (typeof value !== "object" && typeof value !== "function")) return value;
		const source = value as object;
		const prior = seen.get(source);
		if (prior !== undefined) return prior;

		if (this.resolveRetained && typeof value === "object") {
			const original = this.resolveRetained(source);
			if (original !== undefined) return original;
		}

		if (typeof value === "function") {
			if (this.isContextValue(source)) return value;
			const scoped = this.resolveScoped?.(source);
			if (scoped) {
				if (scoped.value === undefined) this.onLoss?.({ kind: "function" });
				return scoped.value;
			}
			return this.wrapFunction(value as (...args: unknown[]) => unknown);
		}

		if (depth >= MAX_CROSSING_DEPTH) throw new CrossingRefusal(TOO_DEEP_MESSAGE);
		if (this.isContextValue(source)) return this.reconcileContextValue(source, seen, depth);
		return this.copyHostValue(source, seen, depth);
	}

	/** Wraps a host function in a context-realm function; the same host function always gets the same wrapper. */
	wrapFunction(fn: (...args: unknown[]) => unknown, name = fn.name): unknown {
		const existing = this.wrappers.get(fn);
		if (existing) return existing;
		const invoke = (self: unknown, args: ArrayLike<unknown>): [boolean, unknown] => {
			try {
				return [true, this.toContext(Reflect.apply(fn, self, Array.prototype.slice.call(args)))];
			} catch (error) {
				const failure = error instanceof CrossingRefusal && name ? new BindingError(name, error.message) : error;
				return [false, this.toContextError(failure)];
			}
		};
		const wrapped = this.helpers.wrap(invoke, name);
		this.wrappers.set(fn, wrapped);
		return wrapped;
	}

	/**
	 * Runs a read of a sandbox value under the sandbox's execution limit. The sandbox sets it; a
	 * read made inside a running script call is already under that call's limit.
	 */
	runBudgeted: <T>(read: () => T) => T = (read) => read();

	/**
	 * Reads a value leaving the sandbox as plain host data, the way every runtime reads one: an
	 * object's own enumerable properties, read once each inside the sandbox realm under the
	 * execution limit, `toJSON` applied and wrapper objects unwrapped, cycles kept, and nothing on
	 * a prototype. A script function carries no data unless `onFunction` stands something in for
	 * it, so the host never receives anything that runs script code. A top-level promise becomes a
	 * host promise of the value it settles to.
	 */
	toHost(value: unknown, options: HostReadOptions = {}): unknown {
		if (typeof value === "function") {
			return options.onFunction ? options.onFunction(value as (...args: unknown[]) => unknown, [...(options.path ?? [])]) : null;
		}
		if (value === null || typeof value !== "object") return value;
		if (!options.onFunction && utilTypes.isPromise(value) && this.isContextValue(value)) {
			const hostPromise = this.settle(value, options);
			// A host that ignores the returned promise must not crash the process: this promise is
			// the runtime's own wrapper around a sandbox result, so attach a terminal handler that
			// keeps its rejection from floating while leaving the host free to await it and observe
			// the rejection through its own reaction.
			hostPromise.catch(() => {});
			this.queuedJobs?.();
			return hostPromise;
		}
		const prefix = options.path ?? [];
		const onFunction = options.onFunction;
		const ops: SnapshotOps = {
			object: () => ({}),
			array: () => [],
			put,
			fn: (fn, keys, depth) => {
				if (!onFunction) return null;
				const path = [...prefix];
				for (let at = 0; at < depth; at++) path.push(keys[at]);
				return onFunction(fn, path);
			},
			lost: (type) => options.onLost?.(type),
		};
		const read = () => this.helpers.snapshot(value, options.copyNamed === true, onFunction !== undefined, ops, MAX_CROSSING_DEPTH);
		try {
			return options.inCall ? read() : this.runBudgeted(read);
		} catch (error) {
			if (error === this.helpers.DEEP) throw new CrossingRefusal(TOO_DEEP_MESSAGE);
			throw error;
		}
	}

	/**
	 * A host promise of what a sandbox promise settles to, subscribed through the realm's own
	 * `then` as it stood before any script ran, so a script that replaced `Promise.prototype.then`
	 * never sees the host wait. The promise's `constructor` is shadowed for the subscription, so
	 * `then` takes the realm's own `Promise` without looking up a `constructor` or `Symbol.species`
	 * a script planted.
	 */
	settle(promise: unknown, options: HostReadOptions = {}): Promise<unknown> {
		return this.settleUnread(promise).then((value) => this.toHost(value, options));
	}

	/**
	 * {@link settle} without the read: the sandbox value the promise fulfilled with, or the reason
	 * it rejected with, so a caller can tell a rejection from a read that failed.
	 */
	settleUnread(promise: unknown): Promise<unknown> {
		const boxed = new Promise<[unknown]>((resolve, reject) => this.runBudgeted(() => this.helpers.then(promise, (value) => resolve([value]), reject)));
		return boxed.then(([value]) => value);
	}

	/** Defines a live, non-configurable accessor property on a context-realm object. */
	defineAccessor(target: object, key: string, accessor: LiveAccessor): void {
		this.helpers.accessor(target, key, this.wrapFunction(accessor.get, "get"), this.wrapFunction(accessor.set, "set"));
	}

	/** Re-creates a thrown value in the context realm; a context-realm value passes through. */
	toContextError(error: unknown): unknown {
		if (error === null || (typeof error !== "object" && typeof error !== "function")) return error;
		if (this.isContextValue(error as object)) return error;
		if (!(error instanceof Error)) return this.toContext(error);

		const name = typeof error.name === "string" ? error.name : "Error";
		const ctorName = BUILTIN_ERRORS.has(name) ? name : error instanceof TypeError ? "TypeError" : error instanceof RangeError ? "RangeError" : "Error";
		const copy = this.helpers.error(name, ctorName, String(error.message));
		for (const key of Object.keys(error)) {
			if (key === "name" || key === "message" || key === "stack") continue;
			this.helpers.define(copy, key, this.toContext((error as unknown as Record<string, unknown>)[key]));
		}
		return copy;
	}

	/**
	 * A context-realm container may still hold host values a host planted in it; the container
	 * is kept when nothing inside needs re-creating, and copied when something does.
	 */
	private reconcileContextValue(source: object, seen: Map<object, unknown>, depth: number): unknown {
		if (!Array.isArray(source) && Object.getPrototypeOf(source) !== this.helpers.Object.prototype) return source;
		seen.set(source, source);
		const record = source as Record<string, unknown>;
		let copy: Record<string, unknown> | unknown[] | null = null;
		const keys = Object.keys(record);
		const read: unknown[] = [];
		for (let i = 0; i < keys.length; i++) {
			const original = record[keys[i]];
			read.push(original);
			const converted = this.toContext(original, seen, depth + 1);
			if (!Object.is(converted, original) && !copy) {
				copy = Array.isArray(source) ? this.helpers.array() : this.helpers.object();
				for (let j = 0; j < i; j++) this.helpers.define(copy, keys[j], read[j]);
				seen.set(source, copy);
			}
			if (copy) this.helpers.define(copy, keys[i], converted);
		}
		return copy ?? source;
	}

	private copyHostValue(source: object, seen: Map<object, unknown>, depth: number): unknown {
		const helpers = this.helpers;

		if (source instanceof Error) {
			const copy = this.toContextError(source);
			seen.set(source, copy);
			return copy;
		}
		if (source instanceof Date) return helpers.date(source.getTime());
		if (source instanceof RegExp) return helpers.regexp(source.source, source.flags);
		if (typeof (source as { then?: unknown }).then === "function") {
			const thenable = source as PromiseLike<unknown>;
			return helpers.promise((resolve, reject) => {
				thenable.then(
					(value) => {
						resolve(this.toContext(value));
						this.queuedJobs?.();
					},
					(error) => {
						reject(this.toContextError(error));
						this.queuedJobs?.();
					},
				);
			});
		}
		if (source instanceof ArrayBuffer) return helpers.typed("ArrayBuffer", new Uint8Array(source.slice(0)));
		if (ArrayBuffer.isView(source)) {
			const bytes = new Uint8Array(source.buffer.slice(source.byteOffset, source.byteOffset + source.byteLength));
			return helpers.typed(source.constructor.name, bytes);
		}
		if (source instanceof Map) {
			const copy = helpers.map();
			seen.set(source, copy);
			for (const [key, value] of source) helpers.mapSet(copy, this.toContext(key, seen, depth + 1), this.toContext(value, seen, depth + 1));
			return copy;
		}
		if (source instanceof Set) {
			const copy = helpers.set();
			seen.set(source, copy);
			for (const value of source) helpers.setAdd(copy, this.toContext(value, seen, depth + 1));
			return copy;
		}

		if (this.onLoss) {
			const loss = copiedObjectLoss(source);
			if (loss) this.onLoss(loss);
		}
		const copy = Array.isArray(source) ? helpers.array() : helpers.object();
		seen.set(source, copy);
		const record = source as Record<string, unknown>;
		for (const key of Object.keys(record)) {
			const value = record[key];
			if (value instanceof LiveAccessor) this.defineAccessor(copy, key, value);
			else helpers.define(copy, key, this.toContext(value, seen, depth + 1));
		}
		return Object.isFrozen(source) ? helpers.freeze(copy) : copy;
	}
}
