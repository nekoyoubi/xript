import type { QuickJSAsyncContext, QuickJSContext, QuickJSHandle } from "quickjs-emscripten-core";
import { textOf } from "./crossing.js";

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

/** A promise rejection inside a mod sandbox that no handler took. */
export interface UnhandledRejection {
	/** The mod whose code was running when the promise rejected, when the runtime knows it; otherwise `null`. */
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

/**
 * Sandbox source defining `describeFailure(e)`, which reads a thrown value into a prototype-free
 * `{ name, message, stack }` without letting a hostile getter escape. Evaluated before any mod
 * runs, so the `String` it captures is the engine's own.
 */
export const DESCRIBE_FAILURE = `
	var failureText = String;
	var failureCreate = Object.create;
	var failureProtoOf = Object.getPrototypeOf;
	var failureDescribe = Object.getOwnPropertyDescriptor;
	var failureGet = Reflect.get;
	var failureShared = [Object.prototype, Array.prototype, failureProtoOf(function () {})];
	function failureField(e, key) {
		for (var target = e; target !== null; target = failureProtoOf(target)) {
			if (target === failureShared[0] || target === failureShared[1] || target === failureShared[2]) return undefined;
			if (failureDescribe(target, key) !== undefined) return failureGet(target, key, e);
		}
		return undefined;
	}
	function describeFailure(e) {
		var name = "Error", message = "", stack = null;
		if (e !== null && (typeof e === "object" || typeof e === "function")) {
			try { var n = failureField(e, "name"); if (typeof n === "string") name = n; } catch (ignored) {}
			try { var m = failureField(e, "message"); if (typeof m === "string") message = m; } catch (ignored) {}
			try { var s = failureField(e, "stack"); if (typeof s === "string") stack = s; } catch (ignored) {}
		} else {
			try { message = failureText(e); } catch (ignored) {}
		}
		var described = failureCreate(null);
		described.name = name;
		described.message = message;
		described.stack = stack;
		return described;
	}
`;

/** The internals key a sandbox's handler loops look the reporter up under. */
export const REPORT_KEY = "__xript_report_handler_error";

type Context = QuickJSContext | QuickJSAsyncContext;

/** Delivers one failure to `listener`, absorbing anything it throws. */
export function deliverHookError(listener: HookErrorListener | undefined, error: HookError): void {
	if (!listener) return;
	try {
		listener(error);
	} catch {
		// a throwing sink never changes what the runtime does
	}
}

const text = textOf;

/**
 * Builds the sandbox-side reporter, a host function taking
 * `(kind, id, phase, owner, name, message, stack)`. The caller stores it on the internals
 * object only when the host set a listener, so without one no thrown value is ever read.
 */
export function newHookErrorReporter(context: Context, listener: HookErrorListener): QuickJSHandle {
	return context.newFunction("reportHandlerError", (kind, id, phase, owner, name, message, stack) => {
		deliverHookError(listener, {
			kind: (text(context, kind) ?? "hook") as HookErrorKind,
			id: text(context, id) ?? "",
			phase: text(context, phase),
			mod: text(context, owner),
			name: text(context, name) ?? "Error",
			message: text(context, message) ?? "",
			stack: text(context, stack),
		});
	});
}
