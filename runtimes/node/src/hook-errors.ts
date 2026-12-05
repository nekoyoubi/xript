import { types } from "node:util";

/**
 * What kind of handler threw: a hook handler or hook fill (`hook`), an `events` subscriber
 * (`event`), or a fragment lifecycle handler (`fragment`).
 */
export type HookErrorKind = "hook" | "event" | "fragment";

/**
 * One handler failure the runtime swallowed. The fire's results are unchanged by it: the
 * handler's result still reads as `undefined`. Held to `spec/hook-error-tests.json`.
 */
export interface HookError {
	kind: HookErrorKind;
	/** The hook id, the event id the handler subscribed to, or the fragment id. */
	id: string;
	/** The hook phase the fire named, or the fragment lifecycle (`mount`, `update`, ...); otherwise `null`. */
	phase: string | null;
	/** The mod that registered the handler, or `null` for host code. */
	mod: string | null;
	/** The thrown value's `name`; `"Error"` when it has none. */
	name: string;
	/** The thrown value's `message`, or the value itself as text when a non-object was thrown. */
	message: string;
	/** The thrown value's `stack`, when it carries one. Engine-specific text. */
	stack: string | null;
}

/** Receives every {@link HookError}. A listener that throws never changes what the runtime does. */
export type HookErrorListener = (error: HookError) => void;

/**
 * A promise rejection inside the sandbox that no handler took by the time the host call that
 * queued it had finished. Held to `spec/rejection-tests.json`.
 */
export interface UnhandledRejection {
	/**
	 * The mod whose code was running when the promise rejected. This runtime hears of a rejection
	 * only after the call has returned, so it is always `null` here.
	 */
	mod: string | null;
	name: string;
	message: string;
	stack: string | null;
}

/** Receives every {@link UnhandledRejection}. A listener that throws never changes what the runtime does. */
export type UnhandledRejectionListener = (rejection: UnhandledRejection) => void;

/** The `name` reported for a hook handler whose promise a synchronous fire refused to read. */
export const ASYNC_HANDLER_ERROR = "AsyncHandlerError";

/** The message reported for a hook handler whose promise a synchronous fire refused to read. */
export function asyncHandlerMessage(hook: string, asyncEntry: string): string {
	return `a handler for hook "${hook}" returned a promise, which a synchronous fire cannot await, so its result reads as undefined. Fire the hook with ${asyncEntry} to await it`;
}

/** The message reported for an `events` subscriber whose promise a synchronous emit refused to read. */
export function asyncSubscriberMessage(eventId: string, asyncEntry: string): string {
	return `a subscriber to event "${eventId}" returned a promise, which a synchronous emit cannot await, so its result reads as undefined. Emit the event with ${asyncEntry} to await it`;
}

/** The message reported for a hook handler whose promise was still pending once nothing was left to settle it. */
export function pendingHandlerMessage(hook: string): string {
	return `a handler for hook "${hook}" returned a promise that never settled: it awaited something that never resolves, and no pending jobs or host work remain, so its result reads as undefined`;
}

/** The message reported for an `events` subscriber whose promise was still pending once nothing was left to settle it. */
export function pendingSubscriberMessage(eventId: string): string {
	return `a subscriber to event "${eventId}" returned a promise that never settled: it awaited something that never resolves, and no pending jobs or host work remain, so its result reads as undefined`;
}

/** A thrown value read into text, by the rules `spec/hook-error-tests.json` pins. */
export interface DescribedFailure {
	name: string;
	message: string;
	stack: string | null;
}

const sharedPrototypes = new WeakSet<object>();

/**
 * Notes a context's `Object.prototype`, `Array.prototype`, and function prototype. Every script in
 * the context shares them, so `describeFailure` never reads a field from one: what is there may
 * be another mod's.
 */
export function noteSharedPrototypes(prototypes: object[]): void {
	for (const prototype of prototypes) sharedPrototypes.add(prototype);
}

/** Whether `target` is a prototype every script in its context shares. */
export function isSharedPrototype(target: object): boolean {
	return sharedPrototypes.has(target);
}

/** `value[key]`, except that a field found on a context's shared prototype reads as `undefined`. */
export function unsharedField(value: object, key: PropertyKey): unknown {
	for (let target: object | null = value; target !== null; target = Reflect.getPrototypeOf(target)) {
		if (sharedPrototypes.has(target)) return undefined;
		if (Reflect.getOwnPropertyDescriptor(target, key)) return Reflect.get(target, key, value);
	}
	return undefined;
}

/**
 * Reads a thrown value. A getter that throws leaves its field at the default; a non-object
 * reads as its text. Nothing is read from a context's shared prototypes. With `trustedGetters`,
 * the value is read outside any call's budget, so no script accessor runs: only data properties
 * on the value and its prototype chain are read, and accessors whose getter is one of
 * `trustedGetters` (the engine's own `stack` getter).
 */
export function describeFailure(value: unknown, trustedGetters?: ReadonlySet<unknown>): DescribedFailure {
	const described: DescribedFailure = { name: "Error", message: "", stack: null };
	if (value === null || (typeof value !== "object" && typeof value !== "function")) {
		try {
			described.message = String(value);
		} catch {
			// a value with no text keeps the empty message
		}
		return described;
	}
	const read = (key: string): unknown => {
		try {
			return trustedGetters ? dataProperty(value, key, trustedGetters) : unsharedField(value, key);
		} catch {
			return undefined;
		}
	};
	const name = read("name");
	const message = read("message");
	const stack = read("stack");
	if (typeof name === "string") described.name = name;
	if (typeof message === "string") described.message = message;
	if (typeof stack === "string") described.stack = stack;
	return described;
}

function dataProperty(value: object, key: string, trustedGetters: ReadonlySet<unknown>): unknown {
	let target: object | null = value;
	for (let depth = 0; target !== null && depth < 32; depth++) {
		if (types.isProxy(target) || sharedPrototypes.has(target)) return undefined;
		const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
		if (descriptor) {
			if ("value" in descriptor) return descriptor.value;
			return trustedGetters.has(descriptor.get) ? Reflect.apply(descriptor.get as () => unknown, value, []) : undefined;
		}
		target = Reflect.getPrototypeOf(target);
	}
	return undefined;
}

/** Delivers one notice to `listener`, absorbing anything it throws. */
export function deliver<T>(listener: ((notice: T) => void) | undefined, notice: T): void {
	if (!listener) return;
	try {
		listener(notice);
	} catch {
		// a throwing sink never changes what the runtime does
	}
}
