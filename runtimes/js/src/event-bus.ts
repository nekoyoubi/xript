import type { QuickJSAsyncContext, QuickJSContext, QuickJSHandle } from "quickjs-emscripten-core";
import { grantedSatisfies } from "./capabilities.js";
import type { CallerContext } from "./caller-context.js";
import { UNTIMED, type HandlerClock } from "./deprecations.js";
import { BindingError } from "./errors.js";
import { EVENT_BUS_KERNEL } from "./event-bus-kernel.js";
import { deliverHookError, type HookErrorListener } from "./hook-errors.js";
import { readResult } from "./callbacks.js";
import { readFromQuickJS, readPrimitive, textOf, readThrown } from "./crossing.js";
import { crossingSite } from "./crossing-notices.js";
import { marshalArgsToQuickJS, marshalToQuickJS, safeDispose } from "./marshal.js";

/** One handler's result from a host emit, tagged with the mod that subscribed it. */
export interface EmitResult {
	owner: string | null;
	value: unknown;
}

/** One handler's raw result from a host emit; the receiver owns `value`. */
export interface EmitHandle {
	owner: string | null;
	value: QuickJSHandle;
}

/** The host's side of the events bus installed in one sandbox. */
export interface EventBus {
	/**
	 * Emits an event and reads each subscriber's result. With `refusePromise`, a result that is a
	 * promise reads as `undefined` and `refusePromise` hears which mod subscribed the handler.
	 */
	emit(eventId: string, args: unknown[], refusePromise?: (owner: string | null) => void): EmitResult[];
	/** Emits an event and hands back each subscriber's result unread. */
	emitHandles(eventId: string, args: unknown[]): EmitHandle[];
	cancelOwned(owner: string | null): number;
	declare(entry: unknown): unknown;
	/** Notes the bus as a load of `owner` begins; `rollback` undoes what it adds, `release` keeps it. */
	checkpoint(owner: string): number;
	rollback(checkpoint: number): number;
	release(checkpoint: number): void;
	dispose(): void;
}

type Context = QuickJSContext | QuickJSAsyncContext;

/** Whether a handle is a native promise, without running script code. */
export function isPromise(context: Context, handle: QuickJSHandle): boolean {
	if (context.typeof(handle) !== "object") return false;
	const state = context.getPromiseState(handle);
	if (state.type === "fulfilled" && state.notAPromise) return false;
	if (state.type === "fulfilled" && state.value !== handle) state.value.dispose();
	if (state.type === "rejected") state.error.dispose();
	return true;
}

/** A per-runtime secret the kernel demands on every host-only call. */
export function busToken(): string {
	const bytes = new Uint8Array(16);
	const crypto = (globalThis as { crypto?: { getRandomValues?: (b: Uint8Array) => Uint8Array } }).crypto;
	if (crypto?.getRandomValues) {
		crypto.getRandomValues(bytes);
	} else {
		for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
	}
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function unwrap(context: Context, result: { error?: QuickJSHandle; value?: QuickJSHandle }, what: string): QuickJSHandle {
	if (result.error) {
		const dumped = readThrown(context, result.error) as { message?: string } | undefined;
		result.error.dispose();
		throw new Error(`${what}: ${dumped?.message ?? String(dumped)}`);
	}
	return result.value as QuickJSHandle;
}

function setFunction(context: Context, target: QuickJSHandle, name: string, fn: (...args: QuickJSHandle[]) => QuickJSHandle | void): void {
	const handle = context.newFunction(name, fn);
	context.setProp(target, name, handle);
	handle.dispose();
}

/**
 * Installs the events bus into a QuickJS context: evaluates the shared kernel, hands it the
 * host object, and keeps the host API it returns. The kernel defines the `events` global.
 */
export function installEventBus(
	context: Context,
	manifestEvents: unknown[] | undefined,
	granted: Set<string>,
	caller: CallerContext,
	clock: HandlerClock = UNTIMED,
	installGlobal = true,
	onHookError?: HookErrorListener,
): EventBus {
	const token = busToken();
	const kernel = unwrap(context, context.evalCode(EVENT_BUS_KERNEL, "xript-event-bus.js"), "event bus kernel");

	const host = context.newObject();
	if (!installGlobal) context.setProp(host, "installGlobal", context.false);
	const tokenHandle = context.newString(token);
	context.setProp(host, "token", tokenHandle);
	tokenHandle.dispose();
	const eventsHandle = context.newString(JSON.stringify(manifestEvents ?? []));
	context.setProp(host, "events", eventsHandle);
	eventsHandle.dispose();
	setFunction(context, host, "caller", () => {
		const current = caller.current();
		return current === null ? context.null : context.newString(current);
	});
	setFunction(context, host, "enter", (owner) => {
		caller.enter(textOf(context, owner));
		clock.start(caller.depth);
	});
	setFunction(context, host, "leave", () => {
		clock.stop(caller.depth);
		caller.leave();
	});
	if (onHookError) {
		const text = (handle: QuickJSHandle | undefined): string | null => textOf(context, handle);
		setFunction(context, host, "report", (event, owner, name, message, stack) => {
			deliverHookError(onHookError, {
				kind: "event",
				id: text(event) ?? "",
				phase: null,
				mod: text(owner),
				name: text(name) ?? "Error",
				message: text(message) ?? "",
				stack: text(stack),
			});
		});
	}
	setFunction(context, host, "satisfies", (capability) => {
		const value = textOf(context, capability);
		return value !== null && grantedSatisfies(granted, value) ? context.true : context.false;
	});

	const installed = context.callFunction(kernel, context.undefined, host);
	kernel.dispose();
	host.dispose();
	const api = unwrap(context, installed, "event bus install");

	function callApi(method: string, args: unknown[]): unknown {
		const handle = callApiHandle(method, args);
		try {
			return readFromQuickJS(context, handle);
		} finally {
			handle.dispose();
		}
	}

	function callApiHandle(method: string, args: unknown[], argListAt = -1): QuickJSHandle {
		const marshalled: QuickJSHandle[] = [];
		try {
			args.forEach((arg, i) => marshalled.push(i === argListAt ? marshalArgsToQuickJS(context, arg as unknown[]) : marshalToQuickJS(context, arg)));
		} catch (error) {
			for (const handle of marshalled) safeDispose(context, handle);
			throw error;
		}
		const fn = context.getProp(api, method);
		const handles = [context.newString(token), ...marshalled];
		const result = context.callFunction(fn, context.undefined, ...handles);
		fn.dispose();
		for (const handle of handles) safeDispose(context, handle);
		if (result.error) {
			const dumped = readThrown(context, result.error) as { name?: string; message?: string; binding?: string } | undefined;
			result.error.dispose();
			const message = dumped?.message ?? String(dumped);
			if (dumped?.name === "BindingError" && typeof dumped.binding === "string") {
				const prefix = `${dumped.binding}(): `;
				throw new BindingError(dumped.binding, message.startsWith(prefix) ? message.slice(prefix.length) : message);
			}
			throw new Error(message);
		}
		return result.value;
	}

	function emitHandles(eventId: string, args: unknown[]): EmitHandle[] {
		const results = callApiHandle("emit", [eventId, args], 1);
		const handles: EmitHandle[] = [];
		try {
			const lengthHandle = context.getProp(results, "length");
			const length = readPrimitive(context, lengthHandle);
			lengthHandle.dispose();
			for (let i = 0; i < (typeof length === "number" ? length : 0); i++) {
				const entry = context.getProp(results, String(i));
				try {
					const ownerHandle = context.getProp(entry, "owner");
					const owner = textOf(context, ownerHandle);
					ownerHandle.dispose();
					handles.push({ owner, value: context.getProp(entry, "value") });
				} finally {
					entry.dispose();
				}
			}
			return handles;
		} catch (error) {
			for (const handle of handles) handle.value.dispose();
			throw error;
		} finally {
			results.dispose();
		}
	}

	return {
		emit(eventId: string, args: unknown[], refusePromise?: (owner: string | null) => void): EmitResult[] {
			const handles = emitHandles(eventId, args);
			try {
				return handles.map(({ owner, value }) => {
					if (context.typeof(value) === "function") return { owner, value: undefined };
					if (refusePromise && isPromise(context, value)) {
						refusePromise(owner);
						return { owner, value: undefined };
					}
					return { owner, value: readResult(context, value, true, crossingSite.event(eventId)) };
				});
			} finally {
				for (const handle of handles) handle.value.dispose();
			}
		},
		emitHandles,
		cancelOwned(owner: string | null): number {
			return callApi("cancelOwned", [owner]) as number;
		},
		declare(entry: unknown): unknown {
			return callApi("declare", [entry]);
		},
		checkpoint(owner: string): number {
			return callApi("checkpoint", [owner]) as number;
		},
		rollback(checkpoint: number): number {
			return callApi("rollback", [checkpoint]) as number;
		},
		release(checkpoint: number): void {
			callApi("release", [checkpoint]);
		},
		dispose(): void {
			if (api.alive) api.dispose();
		},
	};
}
