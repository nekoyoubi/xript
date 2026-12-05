import type {
	QuickJSContext,
	QuickJSHandle,
	QuickJSRuntime,
	QuickJSAsyncContext,
	QuickJSAsyncRuntime,
	QuickJSWASMModule,
} from "quickjs-emscripten-core";
import type { AsyncVariant } from "./quickjs-loader.js";
import { AmbiguousExportError, BindingError, CapabilityDeniedError, CancellationError, InvokeError, ModEntryError, ImportDeniedError, ModuleUnsupportedError, LibraryUnavailableError, LibraryRegistrationError, HostEventsError } from "./errors.js";
import { grantedSatisfies } from "./capabilities.js";
import { findImportSpecifier, findImportSpecifiers, detectCommonJS } from "./module-support.js";
import { marshalArgsToQuickJS, marshalToQuickJS, safeDispose, type LossRecorder } from "./marshal.js";
import { crossingNotices, crossingSite, CrossingNotices, installCrossingNotices, reportInbound } from "./crossing-notices.js";
import { readPrimitive, textOf, readThrown, unwrapCall } from "./crossing.js";
import { containFault, containSurface, guardEngineCallback, guardHostCallbacks, GUARDED_JSON_SOURCE, isExhausted, SAFE_ASYNC_STACK_BYTES, stackLimitBytes } from "./stack-guard.js";
import { CallbackScope, callbackSupportFor, configureCallbacks, functionParamChecks, functionParamViolation, readResult, releaseCallbackSupport, type CallbackSupport } from "./callbacks.js";
import { CallerContext, type CallerLane } from "./caller-context.js";
import { installConsoleSupport, readConsoleArgument, releaseConsoleSupport } from "./console-args.js";
import { DEFAULT_MAX_RETAINED_CALLBACKS } from "./retained.js";
import { retainPositions } from "./retain-positions.js";
import type { DebugOptions, DebugSession } from "./debug-types.js";
import { DebugUnsupportedError } from "./debug-types.js";
import { createDebugController, type DebugController } from "./debug-session.js";
import { instrumentSource } from "./debug-instrument.js";
import type { NodeRef } from "./fragment.js";
import { resolveCallerAware } from "./with-caller.js";
import { HostClock, Park } from "./host-clock.js";
import { afterSweep, outcomeOf, releasePromiseWatches, sweepPromises, watchPromise, type PromiseWatch } from "./promise-watch.js";
import { installEventBus, type EmitResult, type EventBus } from "./event-bus.js";
import { ASYNC_HANDLER_ERROR, asyncHandlerMessage, asyncSubscriberMessage, deliverHookError, DESCRIBE_FAILURE, newHookErrorReporter, pendingHandlerMessage, pendingSubscriberMessage, REPORT_KEY, type HookErrorListener, type UnhandledRejectionListener } from "./hook-errors.js";
import {
	DeprecationChannel,
	SHADOWING_BUILTINS,
	UNTIMED,
	reportShadowedBindings,
	unbudgetedHandlerClock,
	type DeprecationHandler,
	type HandlerClock,
} from "./deprecations.js";
import {
	DEFINE_ACCESSOR_SOURCE,
	hostAccessorFor,
	isAccessorBinding,
	omitsBinding,
	ownMember,
	presenceProbeSource,
	providedBindingPaths,
	type HostAccessor,
} from "./presence.js";

export { missingBindingNames } from "./presence.js";

/**
 * Builds an error through the sandbox's own error factory, so it is a real instance of the
 * class a script catches it as (`BindingError`, `CapabilityDeniedError`, `TypeError`).
 * `null` when the factory is not installed or cannot run, and the caller builds a plain one.
 */
function constructError(
	context: QuickJSContext | QuickJSAsyncContext,
	kind: "binding" | "capability" | "type",
	first: string,
	second = "",
): QuickJSHandle | null {
	const factory = callbackSupportFor(context).errors;
	if (!factory?.alive) return null;
	const args = [context.newString(kind), context.newString(first), context.newString(second)];
	const result = context.callFunction(factory, context.undefined, ...args);
	for (const arg of args) arg.dispose();
	if (result.error) {
		result.error.dispose();
		return null;
	}
	return result.value;
}

function createCapabilityError(
	context: QuickJSContext | QuickJSAsyncContext,
	binding: string,
	capability: string,
): { error: QuickJSHandle } {
	const constructed = constructError(context, "capability", binding, capability);
	if (constructed) return { error: constructed };
	const err = context.newError(
		`${binding}() requires the "${capability}" capability, which hasn't been granted to this script. Ask the app developer to enable it.`,
	);
	const nameStr = context.newString("CapabilityDeniedError");
	defineValue(context, err, "name", nameStr);
	nameStr.dispose();
	const capStr = context.newString(capability);
	defineValue(context, err, "capability", capStr);
	capStr.dispose();
	const bindStr = context.newString(binding);
	defineValue(context, err, "binding", bindStr);
	bindStr.dispose();
	return { error: err };
}

function createTypeError(context: QuickJSContext | QuickJSAsyncContext, message: string): { error: QuickJSHandle } {
	return { error: constructError(context, "type", message) ?? context.newError({ name: "TypeError", message }) };
}

function createBindingError(
	context: QuickJSContext | QuickJSAsyncContext,
	binding: string,
	message: string,
): { error: QuickJSHandle } {
	const constructed = constructError(context, "binding", binding, message);
	if (constructed) return { error: constructed };
	const err = context.newError(`${binding}(): ${message}`);
	const nameStr = context.newString("BindingError");
	defineValue(context, err, "name", nameStr);
	nameStr.dispose();
	const bindStr = context.newString(binding);
	defineValue(context, err, "binding", bindStr);
	bindStr.dispose();
	return { error: err };
}

/**
 * A synchronous call (`execute`, a host-facing export invocation) runs the script to completion,
 * so a promise it ends with has not settled and has no value to hand over; the call belongs in
 * its async counterpart, which awaits it.
 */
function refusePromiseResult(context: QuickJSContext | QuickJSAsyncContext, handle: QuickJSHandle, subject = "execute()", asyncEntry = "executeAsync()"): void {
	const state = context.getPromiseState(handle);
	if (state.type === "fulfilled" && state.notAPromise) return;
	if (state.type === "fulfilled" && state.value !== handle) state.value.dispose();
	if (state.type === "rejected") state.error.dispose();
	handle.dispose();
	throw new Error(
		`${subject} returned a promise, which a synchronous call cannot await. Use ${asyncEntry}, which awaits the promise and returns what it settles to`,
	);
}

/**
 * Reads an `execute()` result under a budget of its own: reading runs the value's getters and
 * `toJSON`, which must not outlast the limit any more than the script could.
 */
function readExecuteResult(
	context: QuickJSContext | QuickJSAsyncContext,
	pushInterruptFrame: (deadline: number, cancellation?: CancellationToken) => () => void,
	handle: QuickJSHandle,
	timeoutMs: number,
	cancellation?: CancellationToken,
): unknown {
	const popInterrupt = pushInterruptFrame(Date.now() + timeoutMs, cancellation);
	try {
		return readAndRelease(context, handle, crossingSite.execute());
	} catch (error) {
		throw interruptAsLimit(error, timeoutMs, cancellation);
	} finally {
		popInterrupt();
	}
}

/** Reads a result for the host and releases its handle, whether or not reading it threw. */
function readAndRelease(context: QuickJSContext | QuickJSAsyncContext, handle: QuickJSHandle, site?: string): unknown {
	try {
		return readResult(context, handle, true, site);
	} finally {
		if (handle.alive) handle.dispose();
	}
}

interface Manifest {
	xript: string;
	name: string;
	version?: string;
	bindings?: Record<string, Binding>;
	hooks?: Record<string, HookDef>;
	slots?: Slot[];
	capabilities?: Record<string, CapabilityDef>;
	events?: EventDef[];
	libraries?: Record<string, LibraryDef>;
	limits?: ExecutionLimits;
	types?: CallbackSupport["types"];
}

interface LibraryDef {
	description: string;
	capability?: string;
	version?: string;
	deprecated?: string;
}

interface Slot {
	id: string;
	accepts: string[];
	description?: string;
	capability?: string;
	payload?: unknown;
	limits?: { timeout_ms?: number };
}

const HOOK_SLOT_ACCEPT = "application/x-xript-hook";

function isHookSlot(slot: Slot): boolean {
	return Array.isArray(slot.accepts) && slot.accepts.includes(HOOK_SLOT_ACCEPT);
}

function effectiveHooks(manifest: Manifest): Record<string, HookDef> {
	const hooks: Record<string, HookDef> = { ...(manifest.hooks ?? {}) };
	for (const slot of manifest.slots ?? []) {
		if (!isHookSlot(slot)) continue;
		if (slot.id in hooks) continue;
		hooks[slot.id] = {
			description: slot.description ?? "",
			capability: slot.capability,
			...(slot.limits?.timeout_ms !== undefined ? { limits: { timeout_ms: slot.limits.timeout_ms } } : {}),
		};
	}
	return hooks;
}

interface EventDef {
	id: string;
	description: string;
	payload?: unknown;
	capability?: string;
}

interface HookDef {
	description: string;
	phases?: string[];
	params?: Parameter[];
	capability?: string;
	async?: boolean;
	limits?: ExecutionLimits;
	deprecated?: string;
}

type Binding = FunctionBinding | NamespaceBinding | AccessorBinding;

interface FunctionBinding {
	description: string;
	params?: Parameter[];
	returns?: unknown;
	async?: boolean;
	capability?: string;
	deprecated?: string;
	optional?: boolean;
}

interface NamespaceBinding {
	description: string;
	members: Record<string, Binding>;
	optional?: boolean;
}

interface AccessorBinding {
	description: string;
	accessor: "get" | "get-set";
	type?: unknown;
	capability?: string;
	deprecated?: string;
	optional?: boolean;
}

interface Parameter {
	name: string;
	type: unknown;
	default?: unknown;
	required?: boolean;
	optional?: boolean;
	variadic?: boolean;
}

interface CapabilityDef {
	description: string;
	risk?: string;
}

interface ExecutionLimits {
	timeout_ms?: number;
	memory_mb?: number;
	max_stack_depth?: number;
	max_retained_callbacks?: number;
}

/**
 * A function a host supplies for a declared binding.
 *
 * Parameters are `any[]` rather than `unknown[]` on purpose. Under `strictFunctionTypes`
 * parameters are contravariant, so an idiomatic typed binding — `(message: string) => void` —
 * is *not* assignable to `(...args: unknown[]) => unknown`, and every host writing typed
 * bindings had to widen them to `unknown` and narrow again inside. The scaffolded app hit this
 * on its own generated code. `any[]` accepts both shapes and still rejects a non-function;
 * arguments arrive as JSON-derived values whatever the signature claims, so the stricter type
 * was never enforcing anything a host could rely on.
 */
export type HostFunction = (...args: any[]) => unknown;
export interface HostNamespace {
	[key: string]: HostFunction | HostNamespace | HostAccessor;
}
export type HostBindings = Record<string, HostFunction | HostNamespace | HostAccessor>;
export type { HostAccessor };

export type LogSeverity = "trace" | "debug" | "info" | "warn" | "error";

export interface ConsoleHandler {
	log?: (...args: unknown[]) => void;
	info?: (...args: unknown[]) => void;
	warn?: (...args: unknown[]) => void;
	error?: (...args: unknown[]) => void;
	debug?: (...args: unknown[]) => void;
	trace?: (...args: unknown[]) => void;
	onLog?: (severity: LogSeverity, ...args: unknown[]) => void;
}

export type AuditDecision = "invoke" | "denied";

export interface AuditEvent {
	binding: string;
	capability: string | null;
	at: number;
	/** `"invoke"` for an allowed host-binding call, `"denied"` for a refused capability decision. */
	decision?: AuditDecision;
	/** Mod that owns the refused export. Present only on denial records. */
	mod?: string;
	/** Hook whose fill was refused. Present only on denial records for hook fills. */
	hook?: string;
}

export interface HardLimits {
	timeout_ms?: number;
	memory_mb?: number;
	max_stack_depth?: number;
}

export class CancellationToken {
	private flag = { cancelled: false };

	cancel(): void {
		this.flag.cancelled = true;
	}

	get cancelled(): boolean {
		return this.flag.cancelled;
	}
}

export interface SandboxOptions {
	manifest: Manifest;
	hostBindings: HostBindings;
	capabilities?: string[];
	libraries?: Record<string, string>;
	console?: ConsoleHandler;
	audit?: (event: AuditEvent) => void;
	hardLimits?: HardLimits;
	cancellation?: CancellationToken;
	debug?: DebugOptions;
	/** Receives deprecation notices; without it each code warns once on `console.warn`. */
	onDeprecation?: DeprecationHandler;
	/** Runs each hook and event fire under the script timeout, a fresh budget per fire. */
	budgetHandlers?: boolean;
	/** Installs the manifest's top-level `events` binding as the `events` global, in place of the built-in bus. */
	hostEvents?: boolean;
	/** `false` stops charging host time (sync binding calls, parking on async bindings) to `timeout_ms`. */
	countHostTime?: boolean;
	/** Receives every hook, event, and fragment lifecycle handler failure the runtime swallows. */
	onHookError?: HookErrorListener;
	/** Accepted so the runtime can warn that this build never calls it. */
	onUnhandledRejection?: UnhandledRejectionListener;
}

/** Stores the handler-failure reporter on the internals object, when the host listens for failures. */
function installHookErrorReporter(context: QuickJSContext | QuickJSAsyncContext, listener: HookErrorListener | undefined): void {
	if (!listener) return;
	const reporter = newHookErrorReporter(context, listener);
	defineValue(context, internalsOf(context), REPORT_KEY, reporter);
	reporter.dispose();
}

export interface ExecutionResult {
	value: unknown;
	duration_ms: number;
}

export function validateLibraryRegistration(manifest: Manifest, libraries: Record<string, string> | undefined): void {
	for (const [specifier, source] of Object.entries(libraries ?? {})) {
		if (!manifest.libraries?.[specifier]) {
			throw new LibraryRegistrationError(specifier, "not declared in the host manifest's libraries map");
		}
		const artifact = detectCommonJS(source);
		if (artifact) {
			throw new LibraryRegistrationError(specifier, `CommonJS artifacts detected (found: ${artifact}); libraries must be pre-bundled ES modules`);
		}
		const nested = findImportSpecifier(source);
		if (nested !== null) {
			throw new LibraryRegistrationError(specifier, `not import-clean: contains an import of "${nested}"; libraries must be self-contained pre-bundled ES modules with no imports of their own`);
		}
	}
}

export function makeLibraryResolver(
	manifest: Manifest,
	libraries: Record<string, string> | undefined,
	granted: Set<string>,
): (specifier: string) => string {
	return (specifier: string) => {
		const declaration = manifest.libraries?.[specifier];
		if (!declaration) throw new ImportDeniedError(specifier);
		if (declaration.capability && !grantedSatisfies(granted, declaration.capability)) {
			const error = new CapabilityDeniedError(specifier, declaration.capability);
			error.message = `import of "${specifier}" requires the "${declaration.capability}" capability, which hasn't been granted to this script. Ask the app developer to enable it.`;
			throw error;
		}
		const source = libraries?.[specifier];
		if (source === undefined) throw new LibraryUnavailableError(specifier);
		return source;
	};
}

function isNamespace(binding: Binding): binding is NamespaceBinding {
	return "members" in binding;
}

function isAccessor(binding: Binding): binding is AccessorBinding {
	return isAccessorBinding(binding);
}

function collectAsyncBindingNames(bindings: Record<string, Binding> | undefined, prefix = ""): string[] {
	if (!bindings) return [];
	const names: string[] = [];
	for (const [name, binding] of Object.entries(bindings)) {
		const qualifiedName = prefix ? `${prefix}.${name}` : name;
		if (isNamespace(binding)) {
			names.push(...collectAsyncBindingNames(binding.members, qualifiedName));
		} else if (!isAccessor(binding) && binding.async) {
			names.push(qualifiedName);
		}
	}
	return names;
}

const CONSOLE_METHOD_SEVERITY: Record<string, LogSeverity> = {
	log: "info",
	info: "info",
	warn: "warn",
	error: "error",
	debug: "debug",
	trace: "trace",
};

/**
 * The QuickJS-WASM build exposes no promise rejection tracker, so this runtime cannot tell a
 * handled rejection from an unhandled one. A host that set `onUnhandledRejection` hears that
 * once, at creation, instead of waiting on a sink that is never called.
 */
function warnUntrackedRejections(handler: ConsoleHandler, options: SandboxOptions): void {
	if (!options.onUnhandledRejection) return;
	dispatchConsole(handler, "warn", "warn", [
		"xript: onUnhandledRejection is set, but the QuickJS-WASM build behind @xriptjs/runtime cannot track unhandled promise rejections, so the sink will never be called. @xriptjs/runtime-node, xript-runtime, and Xript.Runtime support it.",
	]);
}

function dispatchConsole(
	handler: ConsoleHandler,
	method: string,
	severity: LogSeverity,
	args: unknown[],
): void {
	if (handler.onLog) {
		handler.onLog(severity, ...args);
		return;
	}
	const direct = handler[method as keyof ConsoleHandler] as ((...a: unknown[]) => void) | undefined;
	if (direct) {
		direct(...args);
		return;
	}
	const fallback = severity === "warn" ? handler.warn : severity === "error" ? handler.error : handler.log;
	if (fallback) fallback(...args);
}

function injectConsole(
	context: QuickJSContext | QuickJSAsyncContext,
	sandboxConsole: ConsoleHandler,
): void {
	installConsoleSupport(context);
	const consoleObj = context.newObject();

	for (const method of Object.keys(CONSOLE_METHOD_SEVERITY)) {
		const severity = CONSOLE_METHOD_SEVERITY[method];
		const fn = context.newFunction(method, (...handles: QuickJSHandle[]) => {
			const args: unknown[] = [];
			for (const handle of handles) {
				const read = readConsoleArgument(context, handle);
				if ("interrupted" in read) return { error: read.interrupted };
				args.push(read.value);
			}
			dispatchConsole(sandboxConsole, method, severity, args);
		});
		context.setProp(consoleObj, method, fn);
		fn.dispose();
	}

	context.setProp(context.global, "console", consoleObj);
	consoleObj.dispose();
}

/**
 * Replacing the global `Function` leaves the real constructor one `.constructor` away from any
 * function (and its async, generator, and async-generator siblings from theirs), so every one of
 * those prototype links is pointed at a thrower too.
 */
const SEAL_FUNCTION_CONSTRUCTORS = `
	(function () {
		var refuse = function () {
			throw new TypeError("Function() is not permitted. Dynamic code generation is disabled in xript.");
		};
		var prototypes = [
			Object.getPrototypeOf(function () {}),
			Object.getPrototypeOf(async function () {}),
			Object.getPrototypeOf(function* () {}),
			Object.getPrototypeOf(async function* () {}),
		];
		for (var i = 0; i < prototypes.length; i++) {
			Object.defineProperty(prototypes[i], "constructor", { __proto__: null, value: refuse, writable: true, configurable: true });
		}
	})();
`;

function blockCodeGeneration(context: QuickJSContext | QuickJSAsyncContext): void {
	evalAndDispose(context, `
		globalThis.eval = function() {
			throw new TypeError("eval() is not permitted. Dynamic code generation is disabled in xript.");
		};
		globalThis.Function = function() {
			throw new TypeError("Function() is not permitted. Dynamic code generation is disabled in xript.");
		};
		${SEAL_FUNCTION_CONSTRUCTORS}
	`);
	evalAndDispose(context, GUARDED_JSON_SOURCE);
}

/**
 * `queueMicrotask` with the standard semantics, on the engine's own job queue: the callback runs
 * as a promise reaction would, after the current synchronous code and in order with promise jobs.
 * A callback that throws neither fails the code that queued it nor stops the microtasks after it.
 */
const QUEUE_MICROTASK_SOURCE = `
	(function (resolved, then, apply, defineProperty, TypeErrorCtor) {
		var queueMicrotask = function queueMicrotask(callback) {
			if (typeof callback !== "function") throw new TypeErrorCtor("queueMicrotask() needs a function to call.");
			apply(then, resolved, [function () { try { callback(); } catch (e) {} }]);
		};
		defineProperty(globalThis, "queueMicrotask", { __proto__: null, value: queueMicrotask, writable: true, enumerable: false, configurable: true });
	})(Promise.resolve(), Promise.prototype.then, Reflect.apply, Object.defineProperty, TypeError);
`;

function installQueueMicrotask(context: QuickJSContext | QuickJSAsyncContext): void {
	evalAndDispose(context, QUEUE_MICROTASK_SOURCE);
}

/**
 * The built-ins the runtime's own sandbox-side code calls, captured when that code is installed,
 * before any script runs, so a script that later replaces one changes nothing the runtime does.
 */
const CAPTURED_INTRINSICS = `
	var reflectApply = Reflect.apply;
	var defineProperty = Object.defineProperty;
	var objectKeys = Object.keys;
	var objectCreate = Object.create;
	var objectFreeze = Object.freeze;
	var isArray = Array.isArray;
	var ErrorCtor = Error;
	var TypeErrorCtor = TypeError;
	function put(target, key, value) {
		defineProperty(target, key, { __proto__: null, value: value, writable: true, enumerable: true, configurable: true });
	}
	function append(list, value) {
		put(list, list.length, value);
	}
	var setPrototypeOf = Object.setPrototypeOf;
	function bareList() {
		var list = [];
		setPrototypeOf(list, null);
		return list;
	}
`;

const internalsByContext = new WeakMap<QuickJSContext | QuickJSAsyncContext, QuickJSHandle>();

/** The host-held, prototype-free object the runtime's sandbox-side internals live on. No script can reach it. */
function internalsOf(context: QuickJSContext | QuickJSAsyncContext): QuickJSHandle {
	let held = internalsByContext.get(context);
	if (!held) {
		held = context.unwrapResult(context.evalCode(
			`(function () {${CAPTURED_INTRINSICS} var internals = objectCreate(null); internals.put = put; internals.lock = function (target, key, value) { defineProperty(target, key, { __proto__: null, value: value, writable: false, enumerable: false, configurable: false }); }; return internals; })()`,
			"xript-internals.js",
		));
		internalsByContext.set(context, held);
	}
	return held;
}

function internal(context: QuickJSContext | QuickJSAsyncContext, name: string): QuickJSHandle {
	return context.getProp(internalsOf(context), name);
}

/**
 * Defines `key` on `target` as an ordinary writable data property. Unlike an assignment it never
 * reaches a setter, so a name such as `__proto__` lands as a property instead of a prototype.
 */
function defineValue(context: QuickJSContext | QuickJSAsyncContext, target: QuickJSHandle, key: string, value: QuickJSHandle): void {
	const put = internal(context, "put");
	const keyHandle = context.newString(key);
	const result = context.callFunction(put, context.undefined, target, keyHandle, value);
	keyHandle.dispose();
	put.dispose();
	unwrapCall(context, result).dispose();
}

function releaseInternals(context: QuickJSContext | QuickJSAsyncContext): void {
	const held = internalsByContext.get(context);
	internalsByContext.delete(context);
	if (held?.alive) held.dispose();
}

/** Evaluates `body` as the body of a function given the internals object, with the captured intrinsics in scope. */
function installInternals(context: QuickJSContext | QuickJSAsyncContext, body: string): void {
	const fn = context.unwrapResult(context.evalCode(`(function (internals) {${CAPTURED_INTRINSICS}${body}\n})`, "xript-internals.js"));
	const result = context.callFunction(fn, context.undefined, internalsOf(context));
	fn.dispose();
	context.unwrapResult(result).dispose();
}

function evalAndDispose(context: QuickJSContext | QuickJSAsyncContext, code: string): void {
	const result = context.evalCode(code);
	if (result.error) {
		result.error.dispose();
	} else {
		result.value.dispose();
	}
}

function injectErrorClasses(context: QuickJSContext | QuickJSAsyncContext): void {
	const factory = context.evalCode(`(function () {
		var defineProperty = Object.defineProperty;
		function own(target, key, value) {
			defineProperty(target, key, { __proto__: null, value: value, writable: true, enumerable: true, configurable: true });
		}
		class BindingError extends Error {
			constructor(binding, message) {
				super(binding + "(): " + message);
				own(this, "name", "BindingError");
				own(this, "binding", binding);
			}
		}
		class CapabilityDeniedError extends Error {
			constructor(binding, capability) {
				super(binding + '() requires the "' + capability + '" capability, which hasn\\'t been granted to this script. Ask the app developer to enable it.');
				own(this, "name", "CapabilityDeniedError");
				own(this, "capability", capability);
				own(this, "binding", binding);
			}
		}
		globalThis.BindingError = BindingError;
		globalThis.CapabilityDeniedError = CapabilityDeniedError;
		var TypeErrorCtor = TypeError;
		return function (kind, first, second) {
			if (kind === "binding") return new BindingError(first, second);
			if (kind === "capability") return new CapabilityDeniedError(first, second);
			return new TypeErrorCtor(first);
		};
	})()`, "xript-errors.js");
	callbackSupportFor(context).errors = context.unwrapResult(factory);
}

function emitAudit(
	audit: ((event: AuditEvent) => void) | undefined,
	binding: string,
	capability: string | null,
): void {
	if (!audit) return;
	try {
		audit({ binding, capability, at: Date.now(), decision: "invoke" });
	} catch {
		// fire-and-forget: emit failures never break script execution
	}
}

function stripBindingPrefix(error: BindingError): string {
	const prefix = `${error.binding}(): `;
	return error.message.startsWith(prefix) ? error.message.slice(prefix.length) : error.message;
}

/** A host error's message without a leading `<binding>(): `, so the binding error names it once. */
function unprefixed(binding: string, error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	const prefix = `${binding}(): `;
	return message.startsWith(prefix) ? message.slice(prefix.length) : message;
}

const ASYNC_ON_SYNC_TIER_MESSAGE =
	'declares "async": true in the manifest, and the synchronous sandbox cannot await it. The app must create the runtime with the async entry point (initXriptAsync / createSandboxAsync) for this binding to be callable.';

const ASYNC_IN_CALLBACK_MESSAGE =
	"cannot be called from inside a callback passed to a binding: it is async, and a callback runs synchronously";

const ASYNC_FROM_EXECUTE_MESSAGE =
	"is async, and a synchronous call (execute(), invokeExport()) runs to completion, so nothing can await it. Use executeAsync() or invokeExportAsync() instead";

/**
 * How an async sandbox settles the promises its async bindings hand out: `drain` runs the job
 * queue after one settles, as the call that started it, and `syncDepth` counts the synchronous
 * `execute` calls running right now, during which an async binding refuses to start.
 */
interface AsyncHost {
	drain(lane: CallerLane, owner?: string | null): void;
	syncDepth: number;
	/** Promises handed to scripts whose host work has not settled; disposing the runtime releases them. */
	pending: Set<{ dispose(): void }>;
}

const asyncHosts = new WeakMap<QuickJSAsyncContext, AsyncHost>();

function createAsyncUnsupportedStub(
	context: QuickJSContext | QuickJSAsyncContext,
	qualifiedName: string,
): QuickJSHandle {
	return context.newFunction(qualifiedName, () =>
		createBindingError(context, qualifiedName, ASYNC_ON_SYNC_TIER_MESSAGE),
	);
}

/** Reports what a binding's answer lost crossing into the sandbox, once per binding. */
function answerLoss(context: QuickJSContext | QuickJSAsyncContext, qualifiedName: string): LossRecorder | undefined {
	const notices = crossingNotices(context);
	return notices ? (loss) => reportInbound(notices, loss, crossingSite.answer(qualifiedName)) : undefined;
}

function createHostFunctionWrapper(
	context: QuickJSContext | QuickJSAsyncContext,
	qualifiedName: string,
	binding: FunctionBinding,
	hostFn: HostFunction | undefined,
	grantedCapabilities: Set<string>,
	audit?: (binding: string, capability: string | null) => void,
): QuickJSHandle {
	const functionChecks = functionParamChecks(binding.params);
	const support = callbackSupportFor(context);
	const retainsAt = retainPositions(binding.params, support.types);
	return context.newFunction(qualifiedName, (...handles: QuickJSHandle[]) => {
		if (binding.capability && !grantedSatisfies(grantedCapabilities, binding.capability)) {
			return createCapabilityError(context, qualifiedName, binding.capability);
		}

		if (!hostFn) {
			return createBindingError(context, qualifiedName, "not implemented by the app");
		}

		const refusal = functionParamViolation(qualifiedName, functionChecks, (i) => argTypeOf(context, handles[i]));
		if (refusal) return createTypeError(context, refusal);

		if (audit) audit(qualifiedName, binding.capability ?? null);

		const scope = new CallbackScope(context, support, qualifiedName, retainsAt);
		scope.enter();
		try {
			const nativeArgs = handles.map((h, i) => scope.unmarshal(h, i));
			const halted = scope.takeOutcome(undefined);
			if (halted) return { error: halted };
			const stopHostClock = support.hostClock?.enter();
			let result;
			try {
				result = hostFn(...nativeArgs);
			} finally {
				stopHostClock?.();
			}
			const stopped = scope.takeOutcome(undefined);
			if (stopped) return { error: stopped };
			return marshalToQuickJS(context, result, qualifiedName, answerLoss(context, qualifiedName));
		} catch (e) {
			const original = scope.takeOutcome(e);
			if (original) return { error: original };
			if (e instanceof CapabilityDeniedError) {
				return createCapabilityError(context, e.binding, e.capability);
			}
			if (e instanceof BindingError) {
				return createBindingError(context, e.binding, stripBindingPrefix(e));
			}
			return createBindingError(context, qualifiedName, unprefixed(qualifiedName, e));
		} finally {
			scope.close();
		}
	});
}

function argTypeOf(context: QuickJSContext | QuickJSAsyncContext, handle: QuickJSHandle | undefined): string {
	if (handle === undefined) return "undefined";
	const kind = context.typeof(handle);
	if (kind === "object" && context.sameValue(handle, context.null)) return "null";
	return kind;
}

function registerAsyncBinding(
	context: QuickJSAsyncContext,
	qualifiedName: string,
	binding: FunctionBinding,
	hostFn: HostFunction | undefined,
	grantedCapabilities: Set<string>,
	callerContext: CallerContext,
	audit?: (binding: string, capability: string | null) => void,
): QuickJSHandle {
	const capabilityDenied = !!(binding.capability && !grantedSatisfies(grantedCapabilities, binding.capability));
	const missingImpl = !hostFn;

	let asyncImpl: QuickJSHandle = context.undefined;
	if (!capabilityDenied && !missingImpl) {
		const functionChecks = functionParamChecks(binding.params);
		const support = callbackSupportFor(context);
		const retainsAt = retainPositions(binding.params, support.types);
		const settle = async (scope: CallbackScope, nativeArgs: unknown[]) => {
			try {
				const result = await hostFn!(...nativeArgs);
				if (!context.alive) return context.undefined;
				const stopped = scope.takeOutcome(undefined);
				if (stopped) return { error: stopped };
				return marshalToQuickJS(context, result, qualifiedName, answerLoss(context, qualifiedName));
			} catch (e) {
				if (!context.alive) return context.undefined;
				const original = scope.takeOutcome(e);
				if (original) return { error: original };
				if (e instanceof CapabilityDeniedError) {
					return createCapabilityError(context, e.binding, e.capability);
				}
				if (e instanceof BindingError) {
					return createBindingError(context, e.binding, stripBindingPrefix(e));
				}
				return createBindingError(context, qualifiedName, unprefixed(qualifiedName, e));
			} finally {
				scope.close();
			}
		};
		asyncImpl = context.newFunction(qualifiedName, (...handles: QuickJSHandle[]) => {
			const refusal = functionParamViolation(qualifiedName, functionChecks, (i) => argTypeOf(context, handles[i]));
			if (refusal) return createTypeError(context, refusal);
			if (support.depth > 0) return createBindingError(context, qualifiedName, ASYNC_IN_CALLBACK_MESSAGE);
			const host = asyncHosts.get(context);
			if (!host || host.syncDepth > 0) return createBindingError(context, qualifiedName, ASYNC_FROM_EXECUTE_MESSAGE);
			if (audit) audit(qualifiedName, binding.capability ?? null);
			const scope = new CallbackScope(context, support, qualifiedName, retainsAt);
			let nativeArgs: unknown[];
			try {
				nativeArgs = handles.map((h, i) => scope.unmarshal(h, i));
			} catch (e) {
				scope.close();
				throw e;
			}
			const halted = scope.takeOutcome(undefined);
			if (halted) {
				scope.close();
				return { error: halted };
			}
			const lane = callerContext.lane();
			const owner = callerContext.current();
			const deferred = context.newPromise();
			const held = {
				dispose(): void {
					deferred.dispose();
					scope.close();
				},
			};
			host.pending.add(held);
			let pending: Promise<QuickJSHandle | { error: QuickJSHandle }>;
			scope.enter();
			const stopHostClock = support.hostClock?.enter();
			try {
				pending = settle(scope, nativeArgs);
			} finally {
				stopHostClock?.();
				scope.leave();
			}
			lane.park?.start();
			void pending.then((outcome) => {
				const handle = "error" in outcome ? outcome.error : outcome;
				host.pending.delete(held);
				lane.park?.settle();
				if (!context.alive) return;
				if ("error" in outcome) deferred.reject(handle);
				else deferred.resolve(handle);
				safeDispose(context, handle);
				host.drain(lane, owner);
			}, () => undefined);
			return deferred.handle;
		});
	}

	const kind = capabilityDenied ? "denied" : missingImpl ? "missing" : "call";
	const args = [kind, qualifiedName, binding.capability || ""].map((text) => context.newString(text));
	const factory = context.unwrapResult(context.evalCode(ASYNC_GATE_FACTORY_SOURCE, "xript-async-binding.js"));
	const gate = context.callFunction(factory, context.undefined, ...args, asyncImpl);
	factory.dispose();
	for (const handle of args) handle.dispose();
	if (asyncImpl !== context.undefined) asyncImpl.dispose();
	return context.unwrapResult(gate);
}

/** Builds an async binding's sandbox-side wrapper; the binding's names arrive as arguments, never as source. */
const ASYNC_GATE_FACTORY_SOURCE = `(function (kind, name, capability, impl) {
	if (kind === "denied") return function () { throw new CapabilityDeniedError(name, capability); };
	if (kind === "missing") return function () { throw new BindingError(name, "not implemented by the app"); };
	var apply = Reflect.apply;
	return function () { return apply(impl, undefined, arguments); };
})`;

function registerBinding(
	context: QuickJSContext | QuickJSAsyncContext,
	target: QuickJSHandle,
	propName: string,
	qualifiedName: string,
	binding: FunctionBinding,
	hostFn: HostFunction | undefined,
	grantedCapabilities: Set<string>,
	asyncCaller: CallerContext | null,
	audit?: (binding: string, capability: string | null) => void,
): void {
	if (asyncCaller && binding.async) {
		const gateFn = registerAsyncBinding(context as QuickJSAsyncContext, qualifiedName, binding, hostFn, grantedCapabilities, asyncCaller, audit);
		defineValue(context, target, propName, gateFn);
		gateFn.dispose();
	} else if (!asyncCaller && binding.async) {
		const stub = createAsyncUnsupportedStub(context, qualifiedName);
		defineValue(context, target, propName, stub);
		stub.dispose();
	} else {
		const fn = createHostFunctionWrapper(context, qualifiedName, binding, hostFn, grantedCapabilities, audit);
		defineValue(context, target, propName, fn);
		fn.dispose();
	}
}

function registerNamespaceMembers(
	context: QuickJSContext | QuickJSAsyncContext,
	nsObj: QuickJSHandle,
	binding: NamespaceBinding,
	hostNs: HostNamespace | undefined,
	qualifiedPrefix: string,
	grantedCapabilities: Set<string>,
	asyncCaller: CallerContext | null,
	audit?: (binding: string, capability: string | null) => void,
): void {
	for (const [memberName, memberBinding] of Object.entries(binding.members)) {
		const qualifiedName = `${qualifiedPrefix}.${memberName}`;
		if (omitsBinding(memberBinding, hostNs, memberName)) {
			defineValue(context, nsObj, memberName, context.undefined);
		} else if (isAccessor(memberBinding)) {
			registerAccessor(context, nsObj, memberName, qualifiedName, memberBinding, hostNs, grantedCapabilities, audit);
		} else if (isNamespace(memberBinding)) {
			const nestedNsObj = context.newObject();
			const nestedHostNs = ownMember(hostNs, memberName) as HostNamespace | undefined;
			registerNamespaceMembers(
				context,
				nestedNsObj,
				memberBinding,
				nestedHostNs,
				qualifiedName,
				grantedCapabilities,
				asyncCaller,
				audit,
			);
			defineValue(context, nsObj, memberName, nestedNsObj);
			nestedNsObj.dispose();
		} else {
			const hostFn = ownMember(hostNs, memberName) as HostFunction | undefined;
			registerBinding(context, nsObj, memberName, qualifiedName, memberBinding, hostFn, grantedCapabilities, asyncCaller, audit);
		}
	}
}

function registerAccessor(
	context: QuickJSContext | QuickJSAsyncContext,
	target: QuickJSHandle,
	propName: string,
	qualifiedName: string,
	binding: AccessorBinding,
	hostContainer: unknown,
	grantedCapabilities: Set<string>,
	audit?: (binding: string, capability: string | null) => void,
): void {
	const supplied = hostAccessorFor(hostContainer, propName, binding.accessor);
	const gate: FunctionBinding = { description: binding.description, capability: binding.capability };
	const handles: QuickJSHandle[] = [];
	try {
		const define = context.unwrapResult(context.evalCode(DEFINE_ACCESSOR_SOURCE, "xript-accessor.js"));
		handles.push(define);
		const getter = createHostFunctionWrapper(context, qualifiedName, gate, supplied?.get, grantedCapabilities, audit);
		handles.push(getter);
		let setter: QuickJSHandle = context.undefined;
		if (binding.accessor === "get-set") {
			setter = createHostFunctionWrapper(context, qualifiedName, gate, supplied?.set, grantedCapabilities, audit);
			handles.push(setter);
		}
		const key = context.newString(propName);
		handles.push(key);
		const name = context.newString(qualifiedName);
		handles.push(name);
		const result = context.callFunction(define, context.undefined, target, key, getter, setter, name);
		handles.push(context.unwrapResult(result));
	} finally {
		for (const handle of handles) safeDispose(context, handle);
	}
}

function injectBindings(
	context: QuickJSContext | QuickJSAsyncContext,
	manifest: Manifest,
	hostBindings: HostBindings,
	grantedCapabilities: Set<string>,
	asyncCaller: CallerContext | null,
	audit?: (binding: string, capability: string | null) => void,
): void {
	evalAndDispose(context, presenceProbeSource(providedBindingPaths(manifest.bindings, hostBindings)));
	if (!manifest.bindings) return;

	for (const [name, binding] of Object.entries(manifest.bindings)) {
		if (omitsBinding(binding, hostBindings, name)) {
			defineValue(context, context.global, name, context.undefined);
		} else if (isAccessor(binding)) {
			registerAccessor(context, context.global, name, name, binding, hostBindings, grantedCapabilities, audit);
		} else if (isNamespace(binding)) {
			const nsObj = context.newObject();
			const hostNs = ownMember(hostBindings, name) as HostNamespace | undefined;
			registerNamespaceMembers(context, nsObj, binding, hostNs, name, grantedCapabilities, asyncCaller, audit);
			defineValue(context, context.global, name, nsObj);
			nsObj.dispose();
		} else {
			const hostFn = ownMember(hostBindings, name) as HostFunction | undefined;
			registerBinding(context, context.global, name, name, binding, hostFn, grantedCapabilities, asyncCaller, audit);
		}
	}

	freezeNamespaces(context, manifest);
}

/** A function expression that freezes an object and every object reachable through its data properties. */
const DEEP_FREEZE_SOURCE = `function deepFreeze(obj) {
	if (obj === null || (typeof obj !== "object" && typeof obj !== "function")) return obj;
	var keys = Object.getOwnPropertyNames(obj);
	for (var i = 0; i < keys.length; i++) {
		var descriptor = Object.getOwnPropertyDescriptor(obj, keys[i]);
		var value = descriptor && descriptor.value;
		if (value !== null && typeof value === "object" && !Object.isFrozen(value)) deepFreeze(value);
	}
	return Object.freeze(obj);
}`;

function freezeNamespaces(context: QuickJSContext | QuickJSAsyncContext, manifest: Manifest): void {
	if (!manifest.bindings) return;

	const namespaceNames = Object.entries(manifest.bindings)
		.filter(([_, binding]) => isNamespace(binding))
		.map(([name]) => name);

	if (namespaceNames.length === 0) return;

	callWithNames(
		context,
		`(function (names) { ${DEEP_FREEZE_SOURCE} for (var i = 0; i < names.length; i++) deepFreeze(Object.getOwnPropertyDescriptor(globalThis, names[i]).value); })`,
		namespaceNames,
	);
}

/**
 * Locks every global the runtime installed for scripts: each becomes a non-writable,
 * non-configurable property of `globalThis`, and `hooks`, `xript`, `console`, and the error
 * classes are frozen. A mod can then neither replace nor delete a binding another mod calls.
 */
function sealGlobals(context: QuickJSContext | QuickJSAsyncContext, manifest: Manifest): void {
	const names = [...Object.keys(manifest.bindings ?? {}), "hooks", "events", "xript", "console", "BindingError", "CapabilityDeniedError"];
	callWithNames(
		context,
		`(function (names) {
			${DEEP_FREEZE_SOURCE}
			var frozenHolders = { hooks: true, xript: true, console: true, BindingError: true, CapabilityDeniedError: true };
			for (var i = 0; i < names.length; i++) {
				var descriptor = Object.getOwnPropertyDescriptor(globalThis, names[i]);
				if (!descriptor) continue;
				if (descriptor.configurable) {
					if ("value" in descriptor) {
						Object.defineProperty(globalThis, names[i], { __proto__: null, value: descriptor.value, writable: false, enumerable: descriptor.enumerable, configurable: false });
					} else {
						Object.defineProperty(globalThis, names[i], { __proto__: null, get: descriptor.get, set: descriptor.set, enumerable: descriptor.enumerable, configurable: false });
					}
				}
				if (frozenHolders[names[i]] === true && "value" in descriptor) {
					deepFreeze(descriptor.value);
					if (typeof descriptor.value === "function" && descriptor.value.prototype) Object.freeze(descriptor.value.prototype);
				}
			}
		})`,
		names,
	);
}

/** Evaluates `source`, a function expression taking one array of strings, and calls it with `names` as data. */
function callWithNames(context: QuickJSContext | QuickJSAsyncContext, source: string, names: string[]): void {
	const fn = context.unwrapResult(context.evalCode(source, "xript-names.js"));
	const array = context.newArray();
	names.forEach((name, index) => {
		const text = context.newString(name);
		context.setProp(array, index, text);
		text.dispose();
	});
	const result = context.callFunction(fn, context.undefined, array);
	array.dispose();
	fn.dispose();
	context.unwrapResult(result).dispose();
}

export interface FireHookOptions {
	phase?: string;
	data?: unknown;
}

/**
 * Evaluates `factorySource`, a `(function (enterCaller, leaveCaller) { ... })` expression, and
 * calls it with host functions that enter and leave a mod on the caller context. The two are
 * reachable only inside the factory's closure, never as globals.
 */
function evalWithCallerContext(
	context: QuickJSContext | QuickJSAsyncContext,
	callerContext: CallerContext,
	factorySource: string,
	clock: HandlerClock = UNTIMED,
): void {
	const factory = context.unwrapResult(context.evalCode(
		`(function (enterCaller, leaveCaller, internals) {${CAPTURED_INTRINSICS} return (${factorySource})(enterCaller, leaveCaller, internals); })`,
		"xript-dispatch.js",
	));
	const enter = context.newFunction("enterCaller", (owner: QuickJSHandle) => {
		callerContext.enter(textOf(context, owner));
		clock.start(callerContext.depth);
	});
	const leave = context.newFunction("leaveCaller", () => {
		clock.stop(callerContext.depth);
		callerContext.leave();
	});
	const result = context.callFunction(factory, context.undefined, enter, leave, internalsOf(context));
	enter.dispose();
	leave.dispose();
	factory.dispose();
	context.unwrapResult(result).dispose();
}

function injectHookHelpers(context: QuickJSContext | QuickJSAsyncContext, callerContext: CallerContext, clock: HandlerClock): void {
	evalWithCallerContext(context, callerContext, `(function (enterCaller, leaveCaller, internals) {
		${DESCRIBE_FAILURE}
		var handlersByKey = objectCreate(null);
		var owners = objectCreate(null);
		function pairOf(first, second) {
			var pair = bareList();
			pair[0] = first;
			pair[1] = second;
			return pair;
		}
		internals.__xript_report_failure = function(kind, id, phase, owner, e) {
			var report = internals.${REPORT_KEY};
			if (typeof report !== "function") return;
			var described = describeFailure(e);
			try {
				report(kind, id, phase === undefined ? null : phase, typeof owner === "string" ? owner : null, described.name, described.message, described.stack);
			} catch (ignored) {}
		};
		var marks = objectCreate(null);
		var registrations = 0;
		internals.__xript_register_handler = function(key, handler, owner) {
			if (!handlersByKey[key]) {
				handlersByKey[key] = [];
				owners[key] = [];
				marks[key] = [];
			}
			registrations += 1;
			append(handlersByKey[key], handler);
			append(owners[key], typeof owner === "string" ? owner : null);
			append(marks[key], registrations);
		};
		internals.__xript_handler_mark = function() {
			return registrations;
		};
		internals.__xript_drop_handlers_since = function(owner, mark) {
			var keys = objectKeys(handlersByKey);
			for (var k = 0; k < keys.length; k++) {
				var key = keys[k];
				var keptHandlers = [], keptOwners = [], keptMarks = [];
				for (var i = 0; i < handlersByKey[key].length; i++) {
					if (owners[key][i] === owner && marks[key][i] > mark) continue;
					append(keptHandlers, handlersByKey[key][i]);
					append(keptOwners, owners[key][i]);
					append(keptMarks, marks[key][i]);
				}
				handlersByKey[key] = keptHandlers;
				owners[key] = keptOwners;
				marks[key] = keptMarks;
			}
		};
		internals.__xript_fire_handlers = function(key, data, hook, phase) {
			var handlers = handlersByKey[key];
			if (!handlers || handlers.length === 0) return pairOf(bareList(), bareList());
			var reportFailure = internals.__xript_report_failure;
			var args;
			if (typeof data === "object" && data !== null && !isArray(data)) {
				var keys = objectKeys(data);
				args = bareList();
				for (var k = 0; k < keys.length; k++) args[k] = data[keys[k]];
			} else {
				args = data === undefined ? [] : [data];
			}
			var results = bareList();
			var firedOwners = bareList();
			for (var i = 0; i < handlers.length; i++) {
				var owner = owners[key][i];
				firedOwners[i] = owner;
				enterCaller(owner);
				try {
					results[i] = reflectApply(handlers[i], null, args);
				} catch(e) {
					results[i] = undefined;
					reportFailure("hook", hook, phase, owner, e);
				} finally {
					leaveCaller();
				}
			}
			return pairOf(results, firedOwners);
		};
	})`, clock);
}

function registerHandlerInContext(
	context: QuickJSContext | QuickJSAsyncContext,
	registryKey: string,
	handlerHandle: QuickJSHandle,
	owner: string | null,
): void {
	const registerFn = internal(context, "__xript_register_handler");
	const keyStr = context.newString(registryKey);
	const ownerHandle = owner === null ? context.null : context.newString(owner);
	const callResult = context.callFunction(registerFn, context.undefined, keyStr, handlerHandle, ownerHandle);
	keyStr.dispose();
	safeDispose(context, ownerHandle);
	registerFn.dispose();
	if (callResult.error) callResult.error.dispose();
	else callResult.value.dispose();
}

function injectHooks(
	context: QuickJSContext | QuickJSAsyncContext,
	manifest: Manifest,
	grantedCapabilities: Set<string>,
	callerContext: CallerContext,
	clock: HandlerClock,
): void {
	injectHookHelpers(context, callerContext, clock);

	const hooks = effectiveHooks(manifest);
	if (Object.keys(hooks).length === 0) {
		evalAndDispose(context, "globalThis.hooks = {};");
		return;
	}

	const hooksObj = context.newObject();

	for (const [hookName, hookDef] of Object.entries(hooks)) {
		if (hookDef.phases && hookDef.phases.length > 0) {
			const hookNs = context.newObject();

			for (const phase of hookDef.phases) {
				const registryKey = `${hookName}:${phase}`;
				const regFn = context.newFunction(`hooks.${hookName}.${phase}`, (...handles: QuickJSHandle[]) => {
					if (hookDef.capability && !grantedSatisfies(grantedCapabilities, hookDef.capability)) {
						return createCapabilityError(context, `hooks.${hookName}.${phase}`, hookDef.capability);
					}
					if (handles.length === 0) {
						return createBindingError(context, `hooks.${hookName}.${phase}`, "expected a handler function");
					}
					registerHandlerInContext(context, registryKey, handles[0], callerContext.current());
				});
				defineValue(context, hookNs, phase, regFn);
				regFn.dispose();
			}

			defineValue(context, hooksObj, hookName, hookNs);
			hookNs.dispose();
		} else {
			const registryKey = hookName;
			const regFn = context.newFunction(`hooks.${hookName}`, (...handles: QuickJSHandle[]) => {
				if (hookDef.capability && !grantedSatisfies(grantedCapabilities, hookDef.capability)) {
					return createCapabilityError(context, `hooks.${hookName}`, hookDef.capability);
				}
				if (handles.length === 0) {
					return createBindingError(context, `hooks.${hookName}`, "expected a handler function");
				}
				registerHandlerInContext(context, registryKey, handles[0], callerContext.current());
			});
			defineValue(context, hooksObj, hookName, regFn);
			regFn.dispose();
		}
	}

	context.setProp(context.global, "hooks", hooksObj);
	hooksObj.dispose();

}

function freezeHooksAndFragments(
	context: QuickJSContext | QuickJSAsyncContext,
	manifest: Manifest,
): void {
	const hookNsNames = Object.entries(effectiveHooks(manifest))
		.filter(([_, h]) => h.phases && h.phases.length > 0)
		.map(([name]) => name);

	callWithNames(
		context,
		"(function (names) { for (var i = 0; i < names.length; i++) Object.freeze(hooks[names[i]]); if (hooks.fragment) Object.freeze(hooks.fragment); Object.freeze(hooks); })",
		hookNsNames,
	);
}

/** A fragment id as its registry key spells it; an object a script passes reads as its tag. */
function readFragmentId(context: QuickJSContext | QuickJSAsyncContext, handle: QuickJSHandle | undefined): string {
	if (handle === undefined) return "undefined";
	const kind = context.typeof(handle);
	if (kind === "function") return "undefined";
	if (kind === "object" && !context.sameValue(handle, context.null)) return "[object Object]";
	return String(readPrimitive(context, handle));
}

function injectFragmentAPI(context: QuickJSContext | QuickJSAsyncContext, callerContext: CallerContext): void {
	installInternals(context, `
		var fragmentHandlers = objectCreate(null);
		var fragmentOwners = objectCreate(null);
		var fragmentMarks = objectCreate(null);
		var fragmentRegistrations = 0;
		internals.__xript_register_fragment_handler = function(key, handler, owner) {
			if (!fragmentHandlers[key]) {
				fragmentHandlers[key] = [];
				fragmentOwners[key] = [];
				fragmentMarks[key] = [];
			}
			fragmentRegistrations += 1;
			append(fragmentHandlers[key], handler);
			append(fragmentOwners[key], typeof owner === "string" ? owner : null);
			append(fragmentMarks[key], fragmentRegistrations);
		};
		internals.__xript_fragment_handler_mark = function() {
			return fragmentRegistrations;
		};
		internals.__xript_drop_fragment_handlers_since = function(owner, mark) {
			var keys = objectKeys(fragmentHandlers);
			for (var k = 0; k < keys.length; k++) {
				var key = keys[k];
				var keptHandlers = [], keptOwners = [], keptMarks = [];
				for (var i = 0; i < fragmentHandlers[key].length; i++) {
					if (fragmentOwners[key][i] === owner && fragmentMarks[key][i] > mark) continue;
					append(keptHandlers, fragmentHandlers[key][i]);
					append(keptOwners, fragmentOwners[key][i]);
					append(keptMarks, fragmentMarks[key][i]);
				}
				fragmentHandlers[key] = keptHandlers;
				fragmentOwners[key] = keptOwners;
				fragmentMarks[key] = keptMarks;
			}
		};
		internals.__xript_fire_fragment_handlers = function(key, bindings, fragmentId, lifecycle) {
			var handlers = fragmentHandlers[key];
			if (!handlers || handlers.length === 0) return [];
			var reportFailure = internals.__xript_report_failure;
			var allOps = bareList();
			for (var i = 0; i < handlers.length; i++) {
				var fragmentProxy = {
					toggle: function(target, condition) { allOps[allOps.length] = ({ __proto__: null, op: "toggle", selector: target, value: !!condition }); },
					addClass: function(target, className) { allOps[allOps.length] = ({ __proto__: null, op: "addClass", selector: target, value: className }); },
					removeClass: function(target, className) { allOps[allOps.length] = ({ __proto__: null, op: "removeClass", selector: target, value: className }); },
					setText: function(target, text) { allOps[allOps.length] = ({ __proto__: null, op: "setText", selector: target, value: text }); },
					setProp: function(target, prop, value) { allOps[allOps.length] = ({ __proto__: null, op: "setProp", selector: target, prop: prop, value: value }); },
					setAttr: function(target, attr, value) { allOps[allOps.length] = ({ __proto__: null, op: "setAttr", selector: target, attr: attr, prop: attr, value: value }); },
					removeAttr: function(target, attr) { allOps[allOps.length] = ({ __proto__: null, op: "removeAttr", selector: target, attr: attr, prop: attr }); },
					replaceChildren: function(target, content) { allOps[allOps.length] = ({ __proto__: null, op: "replaceChildren", selector: target, value: content }); }
				};
				try {
					reflectApply(handlers[i], undefined, [bindings, fragmentProxy]);
				} catch(e) {
					reportFailure("fragment", fragmentId, lifecycle, fragmentOwners[key][i], e);
				}
			}
			return allOps;
		};
	`);

	const hooksGlobal = context.getProp(context.global, "hooks");
	const fragmentNs = context.newObject();

	const lifecycles = ["mount", "unmount", "update", "suspend", "resume"];
	for (const lifecycle of lifecycles) {
		const regFn = context.newFunction(`hooks.fragment.${lifecycle}`, (...handles: QuickJSHandle[]) => {
			if (handles.length < 2) {
				return createBindingError(context, `hooks.fragment.${lifecycle}`, "expected (fragmentId, handler)");
			}
			const fragmentId = readFragmentId(context, handles[0]);
			const registryKey = `fragment:${lifecycle}:${fragmentId}`;

			const registerFn = internal(context, "__xript_register_fragment_handler");
			const keyStr = context.newString(registryKey);
			const owner = callerContext.current();
			const ownerHandle = owner === null ? context.null : context.newString(owner);
			const callResult = context.callFunction(registerFn, context.undefined, keyStr, handles[1], ownerHandle);
			keyStr.dispose();
			safeDispose(context, ownerHandle);
			registerFn.dispose();
			if (callResult.error) callResult.error.dispose();
			else callResult.value.dispose();
		});
		context.setProp(fragmentNs, lifecycle, regFn);
		regFn.dispose();
	}

	context.setProp(hooksGlobal, "fragment", fragmentNs);
	fragmentNs.dispose();
	hooksGlobal.dispose();
}

function injectExportsAPI(context: QuickJSContext | QuickJSAsyncContext): void {
	installInternals(context, `
		var exportsByOwner = objectCreate(null);
		exportsByOwner[""] = objectCreate(null);
		var exportOwner = "";
		internals.__xript_set_export_owner = function(owner) {
			var key = typeof owner === "string" ? owner : "";
			exportOwner = key;
			if (!exportsByOwner[key]) exportsByOwner[key] = objectCreate(null);
			return key;
		};
		function ownersOf(name) {
			var owners = [];
			var keys = objectKeys(exportsByOwner);
			for (var i = 0; i < keys.length; i++) {
				if (typeof exportsByOwner[keys[i]][name] === "function") append(owners, keys[i]);
			}
			return owners;
		}
		internals.__xript_export_owners_of = ownersOf;
		if (typeof globalThis.xript !== "object" || globalThis.xript === null) globalThis.xript = {};
		globalThis.xript.exports = objectFreeze({
			register: function(name, fn) {
				if (typeof name !== "string" || name.length === 0) {
					throw new TypeErrorCtor("xript.exports.register: name must be a non-empty string");
				}
				if (typeof fn !== "function") {
					throw new TypeErrorCtor("xript.exports.register: fn must be a function");
				}
				exportsByOwner[exportOwner][name] = fn;
			}
		});
		function failure(message, name, fields) {
			var error = new ErrorCtor(message);
			var keys = objectKeys(fields);
			for (var i = 0; i < keys.length; i++) put(error, keys[i], fields[keys[i]]);
			return error;
		}
		internals.__xript_invoke_export = function(name, args, owner) {
			var fn;
			if (typeof owner === "string") {
				var bucket = exportsByOwner[owner];
				fn = bucket ? bucket[name] : undefined;
			} else {
				var owners = ownersOf(name);
				if (owners.length > 1) {
					throw failure("export " + name + " is provided by more than one mod", name, { name: "AmbiguousExportError", export: name, owners: owners });
				}
				fn = owners.length === 1 ? exportsByOwner[owners[0]][name] : undefined;
			}
			if (typeof fn !== "function") {
				throw failure("export " + name + " not found", name, { name: "InvokeError", export: name });
			}
			return reflectApply(fn, null, args || []);
		};
		internals.__xript_harvest_exports = function(ns) {
			var harvested = [];
			var bucket = exportsByOwner[exportOwner];
			var keys = objectKeys(ns);
			for (var i = 0; i < keys.length; i++) {
				var name = keys[i];
				if (name === "default") continue;
				var value = ns[name];
				if (typeof value !== "function") continue;
				if (typeof bucket[name] === "function") continue;
				bucket[name] = value;
				append(harvested, name);
			}
			return harvested;
		};
		internals.__xript_snapshot_exports = function(owner) {
			var copy = objectCreate(null);
			var bucket = exportsByOwner[owner];
			if (!bucket) return null;
			var keys = objectKeys(bucket);
			for (var i = 0; i < keys.length; i++) copy[keys[i]] = bucket[keys[i]];
			return copy;
		};
		internals.__xript_restore_exports = function(owner, snapshot) {
			if (snapshot === null) {
				delete exportsByOwner[owner];
				if (exportOwner === owner) exportsByOwner[owner] = objectCreate(null);
				return;
			}
			exportsByOwner[owner] = snapshot;
		};
		internals.__xript_export_names = function(owner) {
			var names = [];
			var bucket = exportsByOwner[typeof owner === "string" ? owner : ""];
			if (!bucket) return names;
			var keys = objectKeys(bucket);
			for (var i = 0; i < keys.length; i++) {
				if (typeof bucket[keys[i]] === "function") append(names, keys[i]);
			}
			return names;
		};
	`);
}

/** Calls one of the runtime's internal functions with `args`; the caller owns the result handle. */
function callInternal(context: QuickJSContext | QuickJSAsyncContext, name: string, ...args: QuickJSHandle[]): QuickJSHandle {
	const fn = internal(context, name);
	try {
		return unwrapCall(context, context.callFunction(fn, context.undefined, ...args));
	} finally {
		fn.dispose();
	}
}

function internalMark(context: QuickJSContext | QuickJSAsyncContext, name: string): number {
	const handle = callInternal(context, name);
	const mark = readPrimitive(context, handle);
	handle.dispose();
	return typeof mark === "number" ? mark : 0;
}

/**
 * Notes what a mod load is about to add and returns its undo: the hook and fragment handlers and
 * retained callbacks the mod's entry adds from here on, and the exports it registers, which go
 * back to what the mod's namespace held before, and the event subscriptions, declarations and
 * namespace claims it makes, through a bus checkpoint. A load the runtime refuses leaves nothing
 * behind, and an earlier mod of the same name keeps what it had.
 */
function markModLoad(
	context: QuickJSContext | QuickJSAsyncContext,
	bus: EventBus,
	retained: { mark(): number; releaseOwnerSince(owner: string, mark: number): number },
	owner: string,
): ModLoadMark {
	const handlers = internalMark(context, "__xript_handler_mark");
	const fragmentHandlers = internalMark(context, "__xript_fragment_handler_mark");
	const callbacks = retained.mark();
	const checkpoint = bus.checkpoint(owner);
	const ownerHandle = context.newString(owner);
	const exports = callInternal(context, "__xript_snapshot_exports", ownerHandle);
	ownerHandle.dispose();
	return {
		keep() {
			safeDispose(context, exports);
			if (!isExhausted(context)) bus.release(checkpoint);
		},
		refuse() {
			if (isExhausted(context)) return;
			const name = context.newString(owner);
			const marks = [context.newNumber(handlers), context.newNumber(fragmentHandlers)];
			try {
				callInternal(context, "__xript_drop_handlers_since", name, marks[0]).dispose();
				callInternal(context, "__xript_drop_fragment_handlers_since", name, marks[1]).dispose();
				callInternal(context, "__xript_restore_exports", name, exports).dispose();
			} finally {
				for (const handle of [name, ...marks, exports]) safeDispose(context, handle);
			}
			bus.rollback(checkpoint);
			retained.releaseOwnerSince(owner, callbacks);
		},
	};
}

/** What {@link markModLoad} hands back: `refuse` undoes the load, `keep` lets it stand. */
export interface ModLoadMark {
	refuse(): void;
	keep(): void;
}

function exportNamesInContext(context: QuickJSContext | QuickJSAsyncContext, owner: string): string[] {
	const namesFn = internal(context, "__xript_export_names");
	const ownerStr = context.newString(owner);
	const result = context.callFunction(namesFn, context.undefined, ownerStr);
	ownerStr.dispose();
	namesFn.dispose();
	if (result.error) {
		result.error.dispose();
		return [];
	}
	try {
		return readNameList(context, result.value);
	} finally {
		result.value.dispose();
	}
}

/**
 * Reads the strings of an array the runtime's sandbox-side code built, element by element, so
 * no index accessor a script defined on a prototype sees the read.
 */
function readNameList(context: QuickJSContext | QuickJSAsyncContext, list: QuickJSHandle): string[] {
	const names: string[] = [];
	const lengthHandle = context.getProp(list, "length");
	const length = readPrimitive(context, lengthHandle);
	lengthHandle.dispose();
	for (let index = 0; index < (typeof length === "number" ? length : 0); index++) {
		const nameHandle = context.getProp(list, index);
		const name = textOf(context, nameHandle);
		nameHandle.dispose();
		if (name !== null) names.push(name);
	}
	return names;
}

type InvokeErrorDump = { name?: string; message?: string; export?: string; owners?: string[] } | undefined;

function throwInvokeFailure(errorObj: InvokeErrorDump, exportName: string): never {
	if (errorObj?.name === "AmbiguousExportError") {
		throw new AmbiguousExportError(errorObj.export ?? exportName, errorObj.owners ?? []);
	}
	const message = errorObj?.message || String(errorObj);
	const record = errorObj as { name?: unknown; message?: unknown; stack?: unknown } | undefined;
	const isRecord = typeof record === "object" && record !== null;
	throw new InvokeError(errorObj?.export ?? exportName, message, {
		name: isRecord && typeof record.name === "string" ? record.name : "Error",
		message: isRecord ? (typeof record.message === "string" ? record.message : "") : String(errorObj),
		stack: isRecord && typeof record.stack === "string" ? record.stack : null,
	});
}

function callInvokeExport(
	context: QuickJSContext | QuickJSAsyncContext,
	exportName: string,
	args: unknown[],
	owner: string | undefined,
) {
	const argsHandle = marshalArgsToQuickJS(context, args);
	const invokeFn = internal(context, "__xript_invoke_export");
	const nameStr = context.newString(exportName);
	const ownerHandle = owner === undefined ? context.undefined : context.newString(owner);

	const callResult = context.callFunction(invokeFn, context.undefined, nameStr, argsHandle, ownerHandle);
	nameStr.dispose();
	safeDispose(context, argsHandle);
	if (owner !== undefined) ownerHandle.dispose();
	invokeFn.dispose();
	return callResult;
}

/**
 * The mod an export invocation runs on behalf of: the owner the host named, else the single
 * mod whose namespace provides the export. The host's own namespace is no mod.
 */
function exportCaller(
	context: QuickJSContext | QuickJSAsyncContext,
	exportName: string,
	owner: string | undefined,
): string | null {
	if (owner !== undefined) return owner === "" ? null : owner;
	const ownersOf = internal(context, "__xript_export_owners_of");
	const nameStr = context.newString(exportName);
	const result = context.callFunction(ownersOf, context.undefined, nameStr);
	nameStr.dispose();
	ownersOf.dispose();
	if (result.error) {
		result.error.dispose();
		return null;
	}
	try {
		const lengthHandle = context.getProp(result.value, "length");
		const length = readPrimitive(context, lengthHandle);
		lengthHandle.dispose();
		if (length !== 1) return null;
		const ownerHandle = context.getProp(result.value, 0);
		const sole = textOf(context, ownerHandle);
		ownerHandle.dispose();
		return sole === null || sole === "" ? null : sole;
	} finally {
		result.value.dispose();
	}
}

function setExportOwnerInContext(
	context: QuickJSContext | QuickJSAsyncContext,
	owner: string | null,
): void {
	const setter = internal(context, "__xript_set_export_owner");
	const ownerStr = context.newString(owner ?? "");
	const result = context.callFunction(setter, context.undefined, ownerStr);
	ownerStr.dispose();
	setter.dispose();
	if (result.error) result.error.dispose();
	else result.value.dispose();
}

/**
 * What a synchronous export invocation does with a promise result: `true` refuses it, `"mark"`
 * answers {@link PROMISE_RESULT} in its place, `false` reads it as it reads any object.
 */
export type PromiseResultPolicy = boolean | "mark";

/** Stands in for an export's promise result under the `"mark"` policy. */
export const PROMISE_RESULT: unique symbol = Symbol("xript.promiseResult");

function invokeExportInContext(
	context: QuickJSContext | QuickJSAsyncContext,
	exportName: string,
	args: unknown[],
	owner?: string,
	refusePromise: PromiseResultPolicy = false,
): unknown {
	const callResult = callInvokeExport(context, exportName, args, owner);

	if (callResult.error) {
		const errorObj = readThrown(context, callResult.error) as InvokeErrorDump;
		callResult.error.dispose();
		throwInvokeFailure(errorObj, exportName);
	}

	if (refusePromise === "mark" && isPromiseHandle(context, callResult.value)) {
		callResult.value.dispose();
		return PROMISE_RESULT;
	}
	if (refusePromise === true) refusePromiseResult(context, callResult.value, `the export "${exportName}"`, "its async invocation (invokeExportAsync(), invokeModExportAsync(), invokeCommandAsync())");
	const value = readAndRelease(context, callResult.value, crossingSite.export(exportName));
	return value;
}

async function invokeExportAsyncInContext(
	context: QuickJSContext | QuickJSAsyncContext,
	runtime: QuickJSRuntime | QuickJSAsyncRuntime,
	exportName: string,
	args: unknown[],
	owner?: string,
): Promise<unknown> {
	const callResult = callInvokeExport(context, exportName, args, owner);

	if (callResult.error) {
		const errorObj = readThrown(context, callResult.error) as InvokeErrorDump;
		callResult.error.dispose();
		throwInvokeFailure(errorObj, exportName);
	}

	const promiseHandle = callResult.value;
	const resolved = outcomeOf(context, promiseHandle);
	if (promiseHandle.alive) promiseHandle.dispose();
	const drained = runPendingJobs(context, runtime);
	if (drained.error) {
		const errorObj = readThrown(context, drained.error) as InvokeErrorDump;
		if (drained.error.alive) drained.error.dispose();
		throwInvokeFailure(errorObj, exportName);
	}

	const awaited = await resolved;
	if (awaited.error) {
		const errorObj = readThrown(context, awaited.error) as InvokeErrorDump;
		if (awaited.error.alive) awaited.error.dispose();
		throwInvokeFailure(errorObj, exportName);
	}

	const value = readAndRelease(context, awaited.value, crossingSite.export(exportName));
	return value;
}

function fireFragmentHookInContext(
	context: QuickJSContext | QuickJSAsyncContext,
	fragmentId: string,
	lifecycle: string,
	bindings?: Record<string, unknown>,
): RawFragmentOp[] {
	const registryKey = `fragment:${lifecycle}:${fragmentId}`;
	const bindingsHandle = bindings !== undefined
		? marshalToQuickJS(context, bindings)
		: context.undefined;

	const fireFn = internal(context, "__xript_fire_fragment_handlers");
	const keyStr = context.newString(registryKey);
	const idStr = context.newString(fragmentId);
	const lifecycleStr = context.newString(lifecycle);

	const callResult = context.callFunction(fireFn, context.undefined, keyStr, bindingsHandle, idStr, lifecycleStr);
	keyStr.dispose();
	idStr.dispose();
	lifecycleStr.dispose();
	if (bindings !== undefined) safeDispose(context, bindingsHandle);
	fireFn.dispose();

	if (callResult.error) {
		callResult.error.dispose();
		return [];
	}

	try {
		const result = readResult(context, callResult.value) as RawFragmentOp[];
		return Array.isArray(result) ? result : [];
	} finally {
		callResult.value.dispose();
	}
}

/** The handlers one hook fire ran: each result's handle, with the mod that registered it. */
interface FiredHandlers {
	hook: string;
	phase: string | null;
	values: QuickJSHandle[];
	owners: (string | null)[];
}

function isPromiseHandle(context: QuickJSContext | QuickJSAsyncContext, handle: QuickJSHandle): boolean {
	if (context.typeof(handle) !== "object") return false;
	const state = context.getPromiseState(handle);
	if (state.type === "fulfilled" && state.notAPromise) return false;
	if (state.type === "fulfilled" && state.value !== handle) state.value.dispose();
	if (state.type === "rejected") state.error.dispose();
	return true;
}

function releaseFired(fired: FiredHandlers): void {
	for (const handle of fired.values) if (handle.alive) handle.dispose();
}

/**
 * Runs every handler of one hook fire and hands back their result handles unread. The caller
 * owns them and releases each, whether it reads it or awaits it.
 */
function runHookHandlers(
	context: QuickJSContext | QuickJSAsyncContext,
	manifest: Manifest,
	hookName: string,
	options?: FireHookOptions,
	budgeted = false,
): FiredHandlers {
	const phase = options?.phase ? options.phase : null;
	const fired: FiredHandlers = { hook: hookName, phase, values: [], owners: [] };
	const hookDef = effectiveHooks(manifest)[hookName];
	if (!hookDef) return fired;

	let registryKey: string;
	if (phase !== null) {
		if (!hookDef.phases || !hookDef.phases.includes(phase)) {
			return fired;
		}
		registryKey = `${hookName}:${phase}`;
	} else {
		registryKey = hookName;
	}

	const data = options?.data;
	const dataHandle = data !== undefined
		? marshalToQuickJS(context, data)
		: context.undefined;

	const fireFn = internal(context, "__xript_fire_handlers");
	const keyStr = context.newString(registryKey);
	const hookStr = context.newString(hookName);
	const phaseHandle = phase === null ? context.null : context.newString(phase);

	const callResult = context.callFunction(fireFn, context.undefined, keyStr, dataHandle, hookStr, phaseHandle);
	keyStr.dispose();
	hookStr.dispose();
	safeDispose(context, phaseHandle);
	if (data !== undefined) safeDispose(context, dataHandle);
	fireFn.dispose();

	if (callResult.error) {
		const dumped = budgeted ? (readThrown(context, callResult.error) as { message?: string } | undefined) : undefined;
		callResult.error.dispose();
		if (budgeted) throw new Error(dumped?.message ?? String(dumped));
		return fired;
	}

	const pair = callResult.value;
	const arrHandle = context.getProp(pair, 0);
	const ownersHandle = context.getProp(pair, 1);
	pair.dispose();
	try {
		const lengthHandle = context.getProp(arrHandle, "length");
		const length = context.getNumber(lengthHandle);
		lengthHandle.dispose();
		for (let i = 0; i < length; i++) {
			fired.values.push(context.getProp(arrHandle, i));
			const ownerHandle = context.getProp(ownersHandle, i);
			fired.owners.push(context.typeof(ownerHandle) === "string" ? context.getString(ownerHandle) : null);
			ownerHandle.dispose();
		}
		return fired;
	} catch (error) {
		releaseFired(fired);
		throw error;
	} finally {
		arrHandle.dispose();
		ownersHandle.dispose();
	}
}

function fireHookInContext(
	context: QuickJSContext | QuickJSAsyncContext,
	manifest: Manifest,
	hookName: string,
	options?: FireHookOptions,
	budgeted = false,
	onHookError?: HookErrorListener,
): unknown[] {
	const fired = runHookHandlers(context, manifest, hookName, options, budgeted);
	try {
		return fired.values.map((handle, i) => {
			if (isPromiseHandle(context, handle)) {
				refuseAsyncHandler(onHookError, fired.hook, fired.phase, fired.owners[i]);
				return undefined;
			}
			return readResult(context, handle, true, crossingSite.hook(hookName));
		});
	} finally {
		releaseFired(fired);
	}
}

function refuseAsyncHandler(onHookError: HookErrorListener | undefined, hook: string, phase: string | null, mod: string | null): void {
	deliverHookError(onHookError, {
		kind: "hook",
		id: hook,
		phase,
		mod,
		name: ASYNC_HANDLER_ERROR,
		message: asyncHandlerMessage(hook, "fireHookAsync()"),
		stack: null,
	});
}

/**
 * {@link fireHookInContext}, awaiting each handler's promise before reading it. Handlers run
 * exactly as a synchronous fire runs them, in order and all within the fire; only the reading
 * waits. A promise that rejects reads as `undefined` and its reason is reported as a handler
 * failure. Each settled promise is read, and each rejection reported, under `read`, the same
 * budget a synchronous fire reads its results under.
 */
function fireHookAsyncInContext(
	context: QuickJSContext | QuickJSAsyncContext,
	runtime: QuickJSRuntime | QuickJSAsyncRuntime,
	callerContext: CallerContext,
	manifest: Manifest,
	hookName: string,
	options?: FireHookOptions,
	budgeted = false,
	onHookError?: HookErrorListener,
	drain: () => void = () => runPendingJobs(context, runtime),
	read: ReadBudget = UNBUDGETED_READ,
): Promise<unknown[]> {
	const fired = runHookHandlers(context, manifest, hookName, options, budgeted);
	const pending: Array<Promise<unknown>> = [];
	const watches: PromiseWatch[] = [];
	const site = crossingSite.hook(hookName);
	try {
		for (let i = 0; i < fired.values.length; i++) {
			const handle = fired.values[i];
			if (!isPromiseHandle(context, handle)) {
				pending.push(Promise.resolve(readResult(context, handle, true, site)));
				continue;
			}
			const owner = fired.owners[i];
			const watch = watchPromise(context, handle);
			watches.push(watch);
			pending.push(watch.settled.then((settled) => {
				if (settled.pending) {
					deliverHookError(onHookError, { kind: "hook", id: fired.hook, phase: fired.phase, mod: owner, name: ASYNC_HANDLER_ERROR, message: pendingHandlerMessage(fired.hook), stack: null });
					return undefined;
				}
				if (settled.error) {
					const reason = settled.error;
					try {
						if (onHookError) read(() => callerContext.run(owner, () => reportRejectedHandler(context, reason, fired.hook, fired.phase, owner)));
					} finally {
						if (reason.alive) reason.dispose();
					}
					return undefined;
				}
				const value = settled.value;
				return read(() => readAndRelease(context, value, site));
			}));
		}
		drain();
	} catch (error) {
		abandon(pending, watches);
		throw error;
	} finally {
		releaseFired(fired);
	}
	releaseWhenQuiet(context, watches);
	return Promise.all(pending);
}

/** Keeps the results of a fire that failed part way from rejecting with no one listening, and stops waiting on them. */
function abandon(results: Array<Promise<unknown>>, watches: PromiseWatch[] = []): void {
	for (const result of results) result.catch(() => undefined);
	for (const watch of watches) watch.release();
}

/**
 * Settles a fire's watches whose promises are still pending once nothing is left that could
 * settle them: the fire's job queue has run (a fire started inside a binding call waits for the
 * drain of the call around it) and no async binding's host work is outstanding, so
 * a fire never waits forever on a promise that can never settle. On the async sandbox a handler
 * waiting on an async binding keeps the fire waiting until that binding settles and the drain it
 * starts has run, and only a promise still pending after that is given up on.
 */
function releaseWhenQuiet(context: QuickJSContext | QuickJSAsyncContext, watches: PromiseWatch[]): void {
	if (watches.length === 0) return;
	const finish = (): boolean => {
		if (callbackSupportFor(context).scopes.length > 0) return false;
		if ((asyncHosts.get(context as QuickJSAsyncContext)?.pending.size ?? 0) > 0) return false;
		for (const watch of watches) watch.release();
		return true;
	};
	if (!finish()) afterSweep(context, finish);
}

/** Runs a read of script-owned values (getters, `toJSON`) under some budget, or none. */
type ReadBudget = <T>(read: () => T) => T;

const UNBUDGETED_READ: ReadBudget = (read) => read();

/**
 * Reads under the fire budget when the host turned handler budgets on: a fresh `limitMs` per
 * read, and a read the budget stopped raises the execution-limit error a synchronous fire raises.
 */
function fireRead(budget: FireBudget | undefined, limitMs: number): ReadBudget {
	if (!budget) return UNBUDGETED_READ;
	return (read) => {
		const disarm = budget.arm(limitMs);
		try {
			return read();
		} catch (error) {
			throw budget.stopped(error, limitMs);
		} finally {
			disarm();
		}
	};
}

function reportRejectedHandler(
	context: QuickJSContext | QuickJSAsyncContext,
	reason: QuickJSHandle,
	hook: string,
	phase: string | null,
	owner: string | null,
	failureKind: "hook" | "event" = "hook",
): void {
	const report = internal(context, "__xript_report_failure");
	const kind = context.newString(failureKind);
	const id = context.newString(hook);
	const phaseHandle = phase === null ? context.null : context.newString(phase);
	const ownerHandle = owner === null ? context.null : context.newString(owner);
	const result = context.callFunction(report, context.undefined, kind, id, phaseHandle, ownerHandle, reason);
	for (const handle of [report, kind, id, phaseHandle, ownerHandle]) safeDispose(context, handle);
	if (result.error) result.error.dispose();
	else result.value.dispose();
}

export type FragmentOpName =
	| "toggle"
	| "setText"
	| "replaceChildren"
	| "setProp"
	| "setAttr"
	| "removeAttr"
	| "addClass"
	| "removeClass";

/**
 * A command buffer entry. `selector` is the raw target string the mod passed and is always
 * populated: for an HTML-vocabulary fragment it is a working CSS selector, exactly as it
 * always was. `target` is that string parsed into a node reference, which resolves in any
 * vocabulary when it is an id.
 */
export interface FragmentOp {
	op: FragmentOpName;
	selector: string;
	target: NodeRef;
	/** `setProp` / `setAttr` / `removeAttr`. */
	prop?: string;
	/** @deprecated Alias of `prop`, populated only for `setAttr` and `removeAttr`. */
	attr?: string;
	/** Absent on `removeAttr`. */
	value?: unknown;
}

/** An op as it leaves the sandbox, before the host-side pass parses and sanitizes it. */
export interface RawFragmentOp {
	op: FragmentOpName;
	selector: string;
	prop?: string;
	attr?: string;
	value?: unknown;
}

function harvestModuleExports(
	context: QuickJSAsyncContext,
	namespace: QuickJSHandle,
	modName: string,
): string[] {
	const harvestFn = internal(context, "__xript_harvest_exports");
	const callResult = context.callFunction(harvestFn, context.undefined, namespace);
	harvestFn.dispose();
	if (namespace.alive) namespace.dispose();

	if (callResult.error) {
		const errorObj = readThrown(context, callResult.error) as { message?: string } | undefined;
		callResult.error.dispose();
		throw new ModEntryError(
			modName,
			`could not read the module's exports: ${errorObj?.message || String(errorObj)}`,
		);
	}

	try {
		return readNameList(context, callResult.value);
	} finally {
		callResult.value.dispose();
	}
}

export interface SandboxResult {
	execute: (code: string) => ExecutionResult;
	executeAsync: (code: string) => Promise<ExecutionResult>;
	debugExecute: (code: string) => Promise<ExecutionResult>;
	evaluateModule: (modName: string, code: string) => Promise<string[]>;
	/**
	 * `timeoutOverrideMs` stands in for the manifest-wide budget for this one
	 * call — a slot's `limits.timeout_ms` arrives here. The embedder's hard
	 * ceiling still clamps it, so a manifest cannot buy more than the host gave.
	 * `refusePromise` is set by the host-facing synchronous invocations: an export that ends in a
	 * promise is refused rather than handed over unsettled, and in the async sandbox an async
	 * binding refuses to start during the call. A synchronous hook fill dispatch passes `"mark"`:
	 * a promise result comes back as {@link PROMISE_RESULT} instead of being read.
	 */
	invokeExport: (name: string, args: unknown[], owner?: string, timeoutOverrideMs?: number, refusePromise?: PromiseResultPolicy) => unknown;
	invokeExportAsync: (
		name: string,
		args: unknown[],
		owner?: string,
		timeoutOverrideMs?: number,
	) => Promise<unknown>;
	/**
	 * Scopes every subsequent `xript.exports.register` / module harvest to the named
	 * mod's own export namespace. Pass `null` to return to the host bucket.
	 */
	setExportOwner: (owner: string | null) => void;
	/**
	 * Runs the queued promise jobs now under a fresh budget, in the caller frame open now, so a
	 * mod entry's continuations run as that mod before its load returns. Does nothing inside a
	 * binding call.
	 */
	runJobs: () => void;
	/** The names registered in one mod's export namespace, in registration order. */
	exportNames: (owner: string) => string[];
	/** Notes what a load of `owner` is about to add, so a refused load can be undone. */
	markModLoad: (owner: string) => ModLoadMark;
	/** The runtime's deprecation channel. */
	deprecations: DeprecationChannel;
	fireHook: (hookName: string, options?: FireHookOptions) => unknown[];
	/** {@link fireHook}, awaiting each handler's promise before reading it. */
	fireHookAsync: (hookName: string, options?: FireHookOptions) => Promise<unknown[]>;
	fireFragmentHook: (fragmentId: string, lifecycle: string, bindings?: Record<string, unknown>) => RawFragmentOp[];
	emit: (eventId: string, payload?: unknown) => unknown[];
	/** {@link emit} with each result tagged by the mod that subscribed the handler. */
	emitTagged: (eventId: string, payload?: unknown) => EmitResult[];
	/** {@link emit}, awaiting each subscriber's promise before reading it. */
	emitAsync: (eventId: string, payload?: unknown) => Promise<unknown[]>;
	/** {@link emitTagged}, awaiting each subscriber's promise before reading it. */
	emitTaggedAsync: (eventId: string, payload?: unknown) => Promise<EmitResult[]>;
	/** Cancels every subscription `owner` holds and returns how many there were. */
	cancelOwned: (owner: string | null) => number;
	/** Adds an event to the catalogue at runtime; returns the entry as stored. */
	declareEvent: (entry: unknown) => unknown;
	/** Which mod is running right now; the runtime pushes it around every entry into a mod. */
	callerContext: CallerContext;
	debugSession: () => DebugSession | null;
	/** Releases every retained callback the named mod supplied; returns how many. */
	releaseRetained: (modName: string) => number;
	dispose: () => void;
}

function busArgs(payload: unknown): unknown[] {
	return payload === undefined ? [] : [payload];
}

/**
 * The deadline a hook or event fire runs under when the host opted into handler budgets: `arm`
 * pushes it and returns its pop, and `stopped` turns the interruption that ends an over-budget
 * fire into the execution-limit error `execute` would have raised.
 */
interface FireBudget {
	arm(limitMs: number): () => void;
	stopped(error: unknown, limitMs: number): unknown;
}

function fireBudget(
	pushInterruptFrame: (deadline: number, cancellation?: CancellationToken) => () => void,
	cancellation: CancellationToken | undefined,
): FireBudget {
	return {
		arm: (limitMs) => pushInterruptFrame(Date.now() + limitMs, cancellation),
		stopped: (error, limitMs) => interruptAsLimit(error, limitMs, cancellation),
	};
}

/**
 * Runs one hook fire's handlers, under the fire budget when the host turned budgets on, and
 * restores the caller stack on the way out. A fire its budget stopped answers `stoppedValue`.
 */
function runHookFire<T>(
	callerContext: CallerContext,
	budget: FireBudget | undefined,
	limitMs: () => number,
	run: (budgeted: boolean) => T,
	stoppedValue: () => T,
): T {
	const depth = callerContext.depth;
	if (!budget) {
		try {
			return run(false);
		} finally {
			callerContext.unwindTo(depth);
		}
	}
	const limit = limitMs();
	const disarm = budget.arm(limit);
	try {
		return run(true);
	} catch (error) {
		const stopped = budget.stopped(error, limit);
		if (stopped !== error) throw stopped;
		return stoppedValue();
	} finally {
		disarm();
		callerContext.unwindTo(depth);
	}
}

/**
 * The host side of the bus. An emit restores the caller stack on the way out: a handler stopped
 * by its deadline never runs the kernel's per-handler pop.
 */
function busSurface(
	context: QuickJSContext | QuickJSAsyncContext,
	runtime: QuickJSRuntime | QuickJSAsyncRuntime,
	bus: EventBus,
	callerContext: CallerContext,
	onHookError?: HookErrorListener,
	budget?: FireBudget,
	limitMs = DEFAULT_TIMEOUT_MS,
	fires?: HostFires,
) {
	function fire<T>(eventId: string, run: () => T): T {
		const depth = callerContext.depth;
		const disarm = budget?.arm(limitMs);
		try {
			return fires ? fires.run(eventSubject(eventId), run) : run();
		} catch (error) {
			throw budget ? budget.stopped(error, limitMs) : error;
		} finally {
			disarm?.();
			callerContext.unwindTo(depth);
		}
	}
	const emitTagged = (eventId: string, payload?: unknown): EmitResult[] =>
		fire(eventId, () =>
			bus.emit(eventId, busArgs(payload), (owner) =>
				deliverHookError(onHookError, {
					kind: "event",
					id: eventId,
					phase: null,
					mod: owner,
					name: ASYNC_HANDLER_ERROR,
					message: asyncSubscriberMessage(eventId, "emitAsync()"),
					stack: null,
				}),
			),
		);
	/**
	 * {@link emitTagged}, awaiting each subscriber's promise before reading it. The subscribers all
	 * run within the emit, as a synchronous emit runs them; only the reading waits. A promise that
	 * rejects reads as `undefined` and its reason is reported as a handler failure. Every result is
	 * read under the fire budget, a plain one within the emit and a settled one in a fresh budget
	 * of its own.
	 */
	const read = fireRead(budget, limitMs);
	const emitTaggedAsync = (eventId: string, payload?: unknown): Promise<EmitResult[]> => {
		const site = crossingSite.event(eventId);
		const results: Array<Promise<EmitResult>> = [];
		const watches: PromiseWatch[] = [];
		try {
			fire(eventId, () => {
				const handles = bus.emitHandles(eventId, busArgs(payload));
				try {
					for (const { owner, value } of handles) {
						if (context.typeof(value) === "function") {
							results.push(Promise.resolve({ owner, value: undefined }));
						} else if (!isPromiseHandle(context, value)) {
							results.push(Promise.resolve({ owner, value: readResult(context, value, true, site) }));
						} else {
							const watch = watchPromise(context, value);
							watches.push(watch);
							results.push(watch.settled.then((settled) => {
								if (settled.pending) {
									deliverHookError(onHookError, { kind: "event", id: eventId, phase: null, mod: owner, name: ASYNC_HANDLER_ERROR, message: pendingSubscriberMessage(eventId), stack: null });
									return { owner, value: undefined };
								}
								if (settled.error) {
									const reason = settled.error;
									try {
										if (onHookError) read(() => callerContext.run(owner, () => reportRejectedHandler(context, reason, eventId, null, owner, "event")));
									} finally {
										if (reason.alive) reason.dispose();
									}
									return { owner, value: undefined };
								}
								const settledValue = settled.value;
								return { owner, value: read(() => readAndRelease(context, settledValue, site)) };
							}));
						}
					}
				} finally {
					for (const handle of handles) if (handle.value.alive) handle.value.dispose();
				}
			});
			if (fires) fires.drain(eventSubject(eventId));
			else runPendingJobs(context, runtime);
		} catch (error) {
			abandon(results, watches);
			return Promise.reject(error);
		}
		releaseWhenQuiet(context, watches);
		return Promise.all(results);
	};
	return {
		emit: (eventId: string, payload?: unknown) => emitTagged(eventId, payload).map((result) => result.value),
		emitTagged,
		emitAsync: async (eventId: string, payload?: unknown) => (await emitTaggedAsync(eventId, payload)).map((result) => result.value),
		emitTaggedAsync,
		cancelOwned: (owner: string | null) => bus.cancelOwned(owner),
		declareEvent: (entry: unknown) => bus.declare(entry),
		callerContext,
	};
}

/**
 * The fires the host starts itself, outside any binding call. Leaving a handler of one runs the
 * jobs that handler queued while its frame is still open, before the next handler starts, the
 * way a browser runs a microtask checkpoint after each listener of a native event, so each
 * handler's continuations are credited to its own mod. A fire started from script (a mod's
 * emit, or a host fire from inside a binding) cannot run jobs mid-script; its handlers' jobs run
 * when the call that started it runs them, credited to that call's mod.
 */
interface HostFires {
	run<T>(subject: FireSubject, fire: () => T): T;
	/** Whether a handler entered at `depth` belongs to a host-started fire, whose jobs run as it is left. */
	drainsAt(depth: number): boolean;
	settle(depth: number): void;
	/**
	 * Runs the queued jobs an asynchronous fire awaits, under the same budget a handler's jobs run
	 * under. A job its budget stopped is reported to the handler-failure sink against `subject`,
	 * or the fire running now.
	 */
	drain(subject?: FireSubject): void;
}

/** The hook or event a host fire is for, which a stopped handler continuation is reported against. */
interface FireSubject {
	kind: "hook" | "event";
	id: string;
	phase: string | null;
}

function eventSubject(id: string): FireSubject {
	return { kind: "event", id, phase: null };
}

function hookSubject(id: string, options?: FireHookOptions): FireSubject {
	return { kind: "hook", id, phase: options?.phase ? options.phase : null };
}

function hostFireJobs(
	context: QuickJSContext | QuickJSAsyncContext,
	runtime: QuickJSRuntime | QuickJSAsyncRuntime,
	callerContext: CallerContext,
	pushInterruptFrame: (deadline: number, cancellation?: CancellationToken) => () => boolean,
	timeoutMs: number,
	cancellation?: CancellationToken,
	onHookError?: HookErrorListener,
): HostFires {
	let base: number | null = null;
	let current: FireSubject | null = null;
	return {
		run(subject, fire) {
			const previous = base;
			const previousSubject = current;
			base = callbackSupportFor(context).scopes.length === 0 ? callerContext.depth : null;
			current = subject;
			try {
				return fire();
			} finally {
				base = previous;
				current = previousSubject;
			}
		},
		drainsAt(depth) {
			return base !== null && depth === base + 1;
		},
		settle(depth) {
			if (!this.drainsAt(depth)) return;
			this.drain();
		},
		drain(subject) {
			const popInterrupt = pushInterruptFrame(Date.now() + timeoutMs, cancellation);
			let stopped;
			let interrupted = false;
			try {
				stopped = runQueuedJobs(context, runtime);
			} finally {
				interrupted = popInterrupt();
			}
			const reportedAgainst = subject ?? current;
			if ((!stopped && !interrupted) || !reportedAgainst) return;
			interrupted ||= typeof stopped?.message === "string" && stopped.message.includes("interrupted");
			const failure: { name?: unknown; message?: unknown } = !interrupted && stopped ? stopped : cancellation?.cancelled ? new CancellationError() : executionLimitError(timeoutMs);
			deliverHookError(onHookError, {
				...reportedAgainst,
				mod: callerContext.current(),
				name: typeof failure.name === "string" ? failure.name : "Error",
				message: typeof failure.message === "string" ? failure.message : "",
				stack: null,
			});
		},
	};
}

/**
 * Queues the attribution marker: a job that, when the drain reaches it, opens a no-mod frame for
 * every job behind it. It is queued on a promise the runtime made before any script ran, whose
 * own `constructor` is pinned, so no `then`, `constructor`, or species a script planted is ever
 * looked up and a script cannot keep the marker from being queued.
 */
const ATTRIBUTION_MARKER_SOURCE = `(function (marker) {
	var settled = Promise.resolve();
	Object.defineProperty(settled, "constructor", { __proto__: null, value: undefined, writable: false, enumerable: false, configurable: false });
	var then = Promise.prototype.then;
	var apply = Reflect.apply;
	return function () { apply(then, settled, [marker]); };
})`;

/** Installs the attribution marker for `context` and returns the function that queues it. */
function installAttributionMarker(context: QuickJSContext | QuickJSAsyncContext, callerContext: CallerContext): () => void {
	const factory = context.unwrapResult(context.evalCode(ATTRIBUTION_MARKER_SOURCE, "xript-marker.js"));
	const marker = context.newFunction("attributionMarker", () => {
		callerContext.enter(null);
	});
	const queue = context.unwrapResult(context.callFunction(factory, context.undefined, marker));
	factory.dispose();
	marker.dispose();
	defineValue(context, internalsOf(context), "__xript_queue_marker", queue);
	queue.dispose();
	return () => {
		const queueMarker = internal(context, "__xript_queue_marker");
		const result = context.callFunction(queueMarker, context.undefined);
		queueMarker.dispose();
		if (result.error) result.error.dispose();
		else result.value.dispose();
	};
}

/**
 * `clock`, also running a host-started fire's handler jobs as each handler is left. Before a
 * handler of another mod runs in any other fire (one a mod started, or a host fire from inside a
 * binding call), the attribution marker is queued: the jobs the starting call queued ahead of it
 * keep that call's mod, and the handler's continuations, behind it, run as no mod.
 */
function drainingHandlers(clock: HandlerClock, fires: HostFires, callerContext: CallerContext, queueMarker: () => void): HandlerClock {
	return {
		start: (depth) => {
			if (!fires.drainsAt(depth) && callerContext.ownerAt(depth - 2) !== callerContext.current()) queueMarker();
			clock.start(depth);
		},
		stop: (depth) => {
			clock.stop(depth);
			fires.settle(depth);
		},
	};
}

/** The message for a host call into the built-in bus's API while the host's binding is `events`. */
function hostEventsRefusal(api: string): string {
	return `\`${api}\` is not available in host events mode: the host's own \`events\` binding is the bus mods see, so the built-in bus has no subscribers to reach`;
}

/**
 * Refuses construction in host events mode unless the manifest declares a top-level `events`
 * binding for the runtime to install. A manifest `events` catalogue is allowed; it documents the
 * host's events but is wired to no script-visible bus.
 */
function assertHostEventsManifest(manifest: { bindings?: Record<string, unknown> }, hostEvents: boolean | undefined): void {
	if (!hostEvents) return;
	if (!manifest.bindings || !Object.prototype.hasOwnProperty.call(manifest.bindings, "events")) {
		throw new HostEventsError("host events mode needs a top-level `events` binding in the manifest to install as the `events` global; declare one, or construct the runtime without host events mode to get the built-in bus");
	}
}

/** The built-in bus's host API, refused: in host events mode no script can subscribe to it. */
function refusedBusSurface(callerContext: CallerContext): ReturnType<typeof busSurface> {
	const refuse = (api: string) => () => {
		throw new HostEventsError(hostEventsRefusal(api));
	};
	return {
		emit: refuse("emit"),
		emitTagged: refuse("emit"),
		emitAsync: (() => Promise.reject(new HostEventsError(hostEventsRefusal("emitAsync")))) as (eventId: string, payload?: unknown) => Promise<unknown[]>,
		emitTaggedAsync: (() => Promise.reject(new HostEventsError(hostEventsRefusal("emitAsync")))) as (eventId: string, payload?: unknown) => Promise<EmitResult[]>,
		cancelOwned: refuse("cancelOwned"),
		declareEvent: refuse("declareEvent"),
		callerContext,
	};
}

/**
 * The current value of each top-level binding the runtime may install a built-in over, taken
 * once bindings are in place so the end of construction can tell which ones a built-in replaced.
 */
function captureShadowable(
	context: QuickJSContext | QuickJSAsyncContext,
	bindings: Record<string, unknown> | undefined,
): Array<[string, QuickJSHandle]> {
	if (!bindings) return [];
	return SHADOWING_BUILTINS.filter((name) => Object.prototype.hasOwnProperty.call(bindings, name)).map((name) => [
		name,
		context.getProp(context.global, name),
	]);
}

/** The captured bindings whose global no longer holds the host's value; disposes the captures. */
function replacedBindings(context: QuickJSContext | QuickJSAsyncContext, captured: Array<[string, QuickJSHandle]>): string[] {
	const replaced: string[] = [];
	for (const [name, before] of captured) {
		const after = context.getProp(context.global, name);
		if (!context.sameValue(before, after)) replaced.push(name);
		safeDispose(context, after);
		safeDispose(context, before);
	}
	return replaced;
}

/**
 * The schema default deadline, applied where neither a slot nor the manifest
 * declares one. Pinned by `spec/slot-limit-tests.json`.
 */
export const DEFAULT_TIMEOUT_MS = 5000;

function clampLimit(requested: number | undefined, hard: number | undefined): number | undefined {
	if (requested === undefined) return hard;
	if (hard === undefined) return requested;
	return Math.min(requested, hard);
}

interface InterruptFrame {
	deadline: number;
	cancellation?: CancellationToken;
	/** The host clock's reading when the frame was pushed. */
	hostMark: number;
	park?: Park;
	/** Set once the engine is interrupted while this frame is the innermost. */
	interrupted?: boolean;
}

/**
 * Tracks nested execution regions behind a single interrupt handler. QuickJS
 * permits reentrant evaluation, so a host binding can call back into
 * `execute` / `invokeExport` / `evaluateModule` while an outer call is still
 * running. Arming and clearing the handler per call lets the inner region's
 * clear disarm the outer one for the rest of its execution; a frame stack
 * cannot, because the handler stays installed until the stack empties and the
 * tightest live deadline always governs.
 *
 * With a `hostClock` (`countHostTime: false`), each frame's deadline moves back by the host time
 * that accrued while it was live, and by the time its call spent parked on async bindings
 * (`park`), so only the script's own running time spends the budget. Pushing a frame from
 * inside a binding call pauses that call's host time until the frame is popped.
 */
function createInterruptStack(runtime: QuickJSRuntime | QuickJSAsyncRuntime, callerContext: CallerContext, hostClock: HostClock | null = null) {
	const frames: InterruptFrame[] = [];

	function expired(): boolean {
		const now = Date.now();
		const hostTotal = hostClock ? hostClock.total(now) : 0;
		for (const frame of frames) {
			if (frame.cancellation?.cancelled) return true;
			const credit = hostClock ? hostTotal - frame.hostMark + (frame.park?.total(now) ?? 0) : 0;
			if (now >= frame.deadline + credit) return true;
		}
		return false;
	}

	function due(): boolean {
		if (!expired()) return false;
		const innermost = frames[frames.length - 1];
		if (innermost) innermost.interrupted = true;
		return true;
	}

	const handler = guardEngineCallback(runtime, due, true);

	/** Pushes a frame and returns its pop, which answers whether the engine was interrupted while the frame was innermost. */
	return function pushInterruptFrame(deadline: number, cancellation?: CancellationToken, park?: Park): () => boolean {
		const resumeHostClock = hostClock?.suspend();
		const frame: InterruptFrame = { deadline, cancellation, hostMark: hostClock ? hostClock.total() : 0, park };
		frames.push(frame);
		if (frames.length === 1) runtime.setInterruptHandler(handler);
		const callerDepth = callerContext.depth;

		let popped = false;
		return () => {
			if (popped) return frame.interrupted === true;
			popped = true;
			resumeHostClock?.();
			callerContext.unwindTo(callerDepth);
			const index = frames.lastIndexOf(frame);
			if (index !== -1) frames.splice(index, 1);
			if (frames.length === 0) runtime.removeInterruptHandler();
			return frame.interrupted === true;
		};
	};
}

function makeAuditEmitter(audit?: (event: AuditEvent) => void): ((binding: string, capability: string | null) => void) | undefined {
	if (!audit) return undefined;
	return (binding, capability) => emitAudit(audit, binding, capability);
}

/** The one execution-limit error, so every path that reports a deadline reports it identically. */
function executionLimitError(timeoutMs: number): Error {
	return Object.assign(
		new Error(`Script timed out after ${timeoutMs}ms. Optimize your script or ask the app developer to increase the limit.`),
		{ name: "ExecutionLimitError", limit: "timeout_ms" },
	);
}

/**
 * An invocation stopped by its deadline surfaces from QuickJS as an ordinary
 * invocation failure carrying an "interrupted" message. `execute` already maps
 * that to an execution-limit error; an export invocation has to report it the
 * same way rather than blaming the export for the host's budget.
 */
function interruptAsLimit(error: unknown, timeoutMs: number, cancellation?: CancellationToken): unknown {
	const message = error instanceof Error ? error.message : "";
	if (!message.includes("interrupted")) return error;
	if (cancellation?.cancelled) return new CancellationError();
	return executionLimitError(timeoutMs);
}

const callerContexts = new WeakMap<QuickJSContext | QuickJSAsyncContext, CallerContext>();

/**
 * Runs the queued promise jobs, then settles every promise watch those jobs settled. Every drain
 * goes through here, which is how the host hears a sandbox promise settle without a script's
 * `then` ever running. An attribution marker the drain ran left a no-mod frame open for the jobs
 * behind it; the drain closes it again on the way out.
 */
function runPendingJobs(context: QuickJSContext | QuickJSAsyncContext, runtime: QuickJSRuntime | QuickJSAsyncRuntime) {
	const callerContext = callerContexts.get(context);
	const depth = callerContext?.depth ?? 0;
	let drained;
	try {
		drained = runtime.executePendingJobs();
	} finally {
		callerContext?.unwindTo(depth);
	}
	sweepPromises(context);
	return drained;
}

/**
 * Runs every queued promise job now, inside whatever caller frame is open, so the continuations
 * a call queued are credited to the mod whose frame queued them rather than to whichever call
 * next drains the queue; the jobs behind an attribution marker run as no mod. A call made from
 * inside a binding call leaves the queue alone, since running jobs there would run them in the
 * middle of the script that called the binding.
 * Returns what stopped a job (an interrupt), dumped, or `null`.
 */
function runQueuedJobs(
	context: QuickJSContext | QuickJSAsyncContext,
	runtime: QuickJSRuntime | QuickJSAsyncRuntime,
): { message?: string; name?: string } | null {
	if (isExhausted(context) || callbackSupportFor(context).scopes.length > 0) return null;
	let drained;
	try {
		drained = runPendingJobs(context, runtime);
	} catch (error) {
		throw containFault(context, error);
	}
	if (!drained.error) return null;
	const failure = readThrown(context, drained.error) as { message?: string; name?: string } | null;
	if (drained.error.alive) drained.error.dispose();
	return failure ?? { message: "a queued job failed" };
}

function throwFromError(
	thrown: unknown,
	timeoutMs: number,
	cancellation?: CancellationToken,
): never {
	const errorObj = thrown as { message?: string; name?: string } | null | undefined;
	const interrupted =
		errorObj && typeof errorObj === "object" && typeof errorObj.message === "string" && errorObj.message.includes("interrupted");

	if (interrupted) {
		if (cancellation?.cancelled) {
			throw new CancellationError();
		}
		throw executionLimitError(timeoutMs);
	}

	const err = new Error(errorObj?.message || String(errorObj));
	if (errorObj?.name) err.name = errorObj.name;
	Object.assign(err, errorObj);
	throw err;
}

/** Installs `value` as a non-writable, non-configurable global no script can replace or delete. */
function lockGlobal(context: QuickJSContext | QuickJSAsyncContext, name: string, value: QuickJSHandle): void {
	const lock = internal(context, "lock");
	const key = context.newString(name);
	const result = context.callFunction(lock, context.undefined, context.global, key, value);
	key.dispose();
	lock.dispose();
	context.unwrapResult(result).dispose();
}

function injectDebugProbe(context: QuickJSAsyncContext, controller: DebugController): void {
	const shouldStop = controller.makeShouldStop();
	const pause = controller.makePause();

	const shouldFn = context.newFunction(controller.probeNames.shouldStop, (lineHandle: QuickJSHandle) => {
		const line = readPrimitive(context, lineHandle) as number;
		return shouldStop(line) ? context.true : context.false;
	});
	lockGlobal(context, controller.probeNames.shouldStop, shouldFn);
	shouldFn.dispose();

	const pauseFn = context.newAsyncifiedFunction(controller.probeNames.pause, async (...handles: QuickJSHandle[]) => {
		const line = readPrimitive(context, handles[0]) as number;
		const column = readPrimitive(context, handles[1]) as number;
		const locals = handles.length > 2 ? (readResult(context, handles[2], false) as Record<string, unknown>) : {};
		await pause(line, column, locals);
		return context.undefined;
	});
	lockGlobal(context, controller.probeNames.pause, pauseFn);
	pauseFn.dispose();
}

export function createSandboxSync(
	quickjs: QuickJSWASMModule,
	options: SandboxOptions,
): SandboxResult {
	if (options.debug) {
		throw new DebugUnsupportedError(
			"Debugging requires the async sandbox. Use createSandboxAsync (the QuickJS-WASM sync sandbox cannot pause synchronously).",
		);
	}
	const { manifest, capabilities = [], cancellation } = options;
	const callerContext = new CallerContext();
	const hostBindings = resolveCallerAware(options.hostBindings, callerContext);
	const grantedCapabilities = new Set(capabilities);
	validateLibraryRegistration(manifest, options.libraries);
	assertHostEventsManifest(manifest, options.hostEvents);
	const limits = manifest.limits || {};
	const hard = options.hardLimits || {};
	const timeoutMs = clampLimit(limits.timeout_ms ?? 5000, hard.timeout_ms) ?? 5000;
	/**
	 * The budget governing one call. An override (a slot's `limits.timeout_ms`)
	 * replaces the manifest's, and is clamped to the embedder's ceiling rather
	 * than trusted, so a slot may widen only as far as the host allows.
	 */
	const callTimeoutMs = (overrideMs?: number): number =>
		overrideMs === undefined ? timeoutMs : (clampLimit(overrideMs, hard.timeout_ms) ?? timeoutMs);
	const memoryMb = clampLimit(limits.memory_mb, hard.memory_mb);
	const maxStackDepth = clampLimit(limits.max_stack_depth, hard.max_stack_depth);
	const auditEmit = makeAuditEmitter(options.audit);

	const runtime = quickjs.newRuntime();
	const hostClock = options.countHostTime === false ? new HostClock() : null;
	const pushInterruptFrame = createInterruptStack(runtime, callerContext, hostClock);

	if (memoryMb) {
		runtime.setMemoryLimit(memoryMb * 1024 * 1024);
	}
	runtime.setMaxStackSize(stackLimitBytes(maxStackDepth));

	const context = runtime.newContext();
	guardHostCallbacks(context);
	callerContexts.set(context, callerContext);
	const retained = configureCallbacks(context, manifest.types, {
		callerContext,
		limit: limits.max_retained_callbacks ?? DEFAULT_MAX_RETAINED_CALLBACKS,
		timeoutMs,
		pushInterruptFrame,
		runJobs: () => runQueuedJobs(context, runtime),
		cancellation,
	}).retained!;
	callbackSupportFor(context).hostClock = hostClock;

	const sandboxConsole = options.console ?? {};
	warnUntrackedRejections(sandboxConsole, options);

	const asyncBindingNames = collectAsyncBindingNames(manifest.bindings);
	if (asyncBindingNames.length > 0) {
		dispatchConsole(sandboxConsole, "warn", "warn", [
			`xript: the synchronous sandbox cannot await async bindings, so ${asyncBindingNames.map((n) => `${n}()`).join(", ")} will throw if called. Create the runtime with initXriptAsync() to enable them.`,
		]);
	}

	installCrossingNotices(context, new CrossingNotices((message) => dispatchConsole(sandboxConsole, "warn", "warn", [message])));
	injectConsole(context, sandboxConsole);
	blockCodeGeneration(context);
	installQueueMicrotask(context);
	const queueMarker = installAttributionMarker(context, callerContext);
	injectErrorClasses(context);
	injectBindings(context, manifest, hostBindings, grantedCapabilities, null, auditEmit);
	const shadowable = captureShadowable(context, manifest.bindings);
	const deprecations = new DeprecationChannel(options.onDeprecation);
	const handlerBudget = options.budgetHandlers ? fireBudget(pushInterruptFrame, cancellation) : undefined;
	const hostFires = hostFireJobs(context, runtime, callerContext, pushInterruptFrame, timeoutMs, cancellation, options.onHookError);
	const clock: HandlerClock = drainingHandlers(handlerBudget ? UNTIMED : unbudgetedHandlerClock(timeoutMs, deprecations), hostFires, callerContext, queueMarker);
	injectHooks(context, manifest, grantedCapabilities, callerContext, clock);
	installHookErrorReporter(context, options.onHookError);
	const bus = installEventBus(context, manifest.events, grantedCapabilities, callerContext, clock, !options.hostEvents, options.onHookError);
	injectFragmentAPI(context, callerContext);
	injectExportsAPI(context);
	freezeHooksAndFragments(context, manifest);
	reportShadowedBindings(deprecations, replacedBindings(context, shadowable));
	sealGlobals(context, manifest);

	function execute(code: string): ExecutionResult {
		if (cancellation?.cancelled) throw new CancellationError();
		const popInterrupt = pushInterruptFrame(Date.now() + timeoutMs, cancellation);
		const start = performance.now();
		let result;
		try {
			result = context.evalCode(code, "xript-script.js");
		} finally {
			popInterrupt();
		}
		const duration_ms = performance.now() - start;

		if (result.error) {
			const errorObj = readThrown(context, result.error);
			result.error.dispose();
			throwFromError(errorObj, timeoutMs, cancellation);
		}

		refusePromiseResult(context, result.value);
		const value = readExecuteResult(context, pushInterruptFrame, result.value, timeoutMs, cancellation);
		return { value, duration_ms };
	}

	async function executeAsync(code: string): Promise<ExecutionResult> {
		if (cancellation?.cancelled) throw new CancellationError();
		const wrappedCode = `(async () => { ${code}\n})()`;
		const popInterrupt = pushInterruptFrame(Date.now() + timeoutMs, cancellation);
		const start = performance.now();
		let result;
		try {
			result = context.evalCode(wrappedCode, "xript-script.js");
		} finally {
			popInterrupt();
		}

		if (result.error) {
			const errorObj = readThrown(context, result.error);
			if (result.error.alive) result.error.dispose();
			throwFromError(errorObj, timeoutMs, cancellation);
		}

		const promiseHandle = result.value;
		const resolved = outcomeOf(context, promiseHandle);
		if (promiseHandle.alive) promiseHandle.dispose();
		const popJobs = pushInterruptFrame(Date.now() + timeoutMs, cancellation);
		let drained;
		try {
			drained = runPendingJobs(context, runtime);
		} catch (error) {
			throw containFault(context, error);
		} finally {
			popJobs();
		}
		if (drained.error) {
			const stopped = readThrown(context, drained.error);
			if (drained.error.alive) drained.error.dispose();
			throwFromError(stopped, timeoutMs, cancellation);
		}

		const awaited = await resolved;
		const duration_ms = performance.now() - start;

		if (awaited.error) {
			const errorObj = readThrown(context, awaited.error);
			if (awaited.error.alive) awaited.error.dispose();
			throwFromError(errorObj, timeoutMs, cancellation);
		}

		const value = readExecuteResult(context, pushInterruptFrame, awaited.value, timeoutMs, cancellation);
		return { value, duration_ms };
	}

	function invokeExport(name: string, args: unknown[], owner?: string, timeoutOverrideMs?: number, refusePromise: PromiseResultPolicy = false): unknown {
		if (cancellation?.cancelled) throw new CancellationError();
		const budgetMs = callTimeoutMs(timeoutOverrideMs);
		const popInterrupt = pushInterruptFrame(Date.now() + budgetMs, cancellation);
		try {
			return callerContext.run(exportCaller(context, name, owner), () => {
				const value = invokeExportInContext(context, name, args, owner, refusePromise);
				const stopped = runQueuedJobs(context, runtime);
				if (stopped) throwFromError(stopped, budgetMs, cancellation);
				return value;
			});
		} catch (error) {
			throw interruptAsLimit(error, budgetMs, cancellation);
		} finally {
			popInterrupt();
		}
	}

	async function invokeExportAsync(
		name: string,
		args: unknown[],
		owner?: string,
		timeoutOverrideMs?: number,
	): Promise<unknown> {
		if (cancellation?.cancelled) throw new CancellationError();
		const budgetMs = callTimeoutMs(timeoutOverrideMs);
		const popInterrupt = pushInterruptFrame(Date.now() + budgetMs, cancellation);
		try {
			return await callerContext.runAsync(exportCaller(context, name, owner), () =>
				invokeExportAsyncInContext(context, runtime, name, args, owner),
			);
		} catch (error) {
			throw interruptAsLimit(error, budgetMs, cancellation);
		} finally {
			popInterrupt();
		}
	}

	/** Runs the queued promise jobs under a fresh budget, in the caller frame open now. */
	function runJobs(): void {
		const popInterrupt = pushInterruptFrame(Date.now() + timeoutMs, cancellation);
		let stopped;
		try {
			stopped = runQueuedJobs(context, runtime);
		} finally {
			popInterrupt();
		}
		if (stopped) throwFromError(stopped, timeoutMs, cancellation);
	}

	function setExportOwner(owner: string | null): void {
		setExportOwnerInContext(context, owner);
	}

	const hookLimitMs = (hookName: string) => () => callTimeoutMs(effectiveHooks(manifest)[hookName]?.limits?.timeout_ms);

	function fireHook(hookName: string, opts?: FireHookOptions): unknown[] {
		return runHookFire(
			callerContext,
			handlerBudget,
			hookLimitMs(hookName),
			(budgeted) => hostFires.run(hookSubject(hookName, opts), () => fireHookInContext(context, manifest, hookName, opts, budgeted, options.onHookError)),
			() => [],
		);
	}

	function fireHookAsync(hookName: string, opts?: FireHookOptions): Promise<unknown[]> {
		return runHookFire(
			callerContext,
			handlerBudget,
			hookLimitMs(hookName),
			(budgeted) => hostFires.run(hookSubject(hookName, opts), () => fireHookAsyncInContext(context, runtime, callerContext, manifest, hookName, opts, budgeted, options.onHookError, () => hostFires.drain(), fireRead(handlerBudget, hookLimitMs(hookName)()))),
			() => Promise.resolve([]),
		);
	}

	function fireFragmentHook(fragmentId: string, lifecycle: string, bindings?: Record<string, unknown>): RawFragmentOp[] {
		return fireFragmentHookInContext(context, fragmentId, lifecycle, bindings);
	}

	function releaseRetained(modName: string): number {
		return retained.releaseOwner(modName);
	}

	function debugExecute(): Promise<ExecutionResult> {
		return Promise.reject(
			new DebugUnsupportedError("Debugging requires the async sandbox; this sync sandbox has no debug session."),
		);
	}

	function evaluateModule(): Promise<string[]> {
		return Promise.reject(new ModuleUnsupportedError());
	}

	function debugSession(): DebugSession | null {
		return null;
	}

	function dispose(): void {
		if (isExhausted(context)) return;
		bus.dispose();
		releaseConsoleSupport(context);
		releaseCallbackSupport(context);
		releaseInternals(context);
		releasePromiseWatches(context);
		context.dispose();
		runtime.dispose();
	}

	return containSurface(context, { execute, executeAsync, debugExecute, evaluateModule, invokeExport, invokeExportAsync, setExportOwner, runJobs, exportNames: (owner: string) => exportNamesInContext(context, owner), markModLoad: (owner: string) => markModLoad(context, bus, retained, owner), deprecations, fireHook, fireHookAsync, fireFragmentHook, ...(options.hostEvents ? refusedBusSurface(callerContext) : busSurface(context, runtime, bus, callerContext, options.onHookError, handlerBudget, callTimeoutMs(), hostFires)), debugSession, releaseRetained, dispose });
}

export async function createSandboxAsync(
	options: SandboxOptions,
	variant?: AsyncVariant,
): Promise<SandboxResult> {
	const { newAsyncContext } = await import("#quickjs-async");

	const { manifest, capabilities = [], cancellation } = options;
	assertHostEventsManifest(manifest, options.hostEvents);
	const callerContext = new CallerContext();
	const hostBindings = resolveCallerAware(options.hostBindings, callerContext);
	const grantedCapabilities = new Set(capabilities);
	const limits = manifest.limits || {};
	const hard = options.hardLimits || {};
	const timeoutMs = clampLimit(limits.timeout_ms ?? 5000, hard.timeout_ms) ?? 5000;
	/**
	 * The budget governing one call. An override (a slot's `limits.timeout_ms`)
	 * replaces the manifest's, and is clamped to the embedder's ceiling rather
	 * than trusted, so a slot may widen only as far as the host allows.
	 */
	const callTimeoutMs = (overrideMs?: number): number =>
		overrideMs === undefined ? timeoutMs : (clampLimit(overrideMs, hard.timeout_ms) ?? timeoutMs);
	const memoryMb = clampLimit(limits.memory_mb, hard.memory_mb);
	const maxStackDepth = clampLimit(limits.max_stack_depth, hard.max_stack_depth);
	const auditEmit = makeAuditEmitter(options.audit);

	const context = await newAsyncContext(variant);
	guardHostCallbacks(context);
	callerContexts.set(context, callerContext);
	const runtime = context.runtime;
	const hostClock = options.countHostTime === false ? new HostClock() : null;
	const pushInterruptFrame = createInterruptStack(runtime, callerContext, hostClock);
	const retained = configureCallbacks(context, manifest.types, {
		callerContext,
		limit: limits.max_retained_callbacks ?? DEFAULT_MAX_RETAINED_CALLBACKS,
		timeoutMs,
		pushInterruptFrame,
		runJobs: () => runQueuedJobs(context, runtime),
		cancellation,
	}).retained!;
	callbackSupportFor(context).hostClock = hostClock;

	validateLibraryRegistration(manifest, options.libraries);
	const resolveLibrary = makeLibraryResolver(manifest, options.libraries, grantedCapabilities);

	runtime.setModuleLoader((moduleName) => {
		try {
			return { value: resolveLibrary(moduleName) };
		} catch (error) {
			return { error: error as Error };
		}
	});

	if (memoryMb) {
		runtime.setMemoryLimit(memoryMb * 1024 * 1024);
	}
	runtime.setMaxStackSize(stackLimitBytes(maxStackDepth, SAFE_ASYNC_STACK_BYTES));

	const sandboxConsole = options.console ?? {};
	warnUntrackedRejections(sandboxConsole, options);

	const debugController = options.debug ? createDebugController(options.debug, "instrumented") : null;

	installCrossingNotices(context, new CrossingNotices((message) => dispatchConsole(sandboxConsole, "warn", "warn", [message])));
	injectConsole(context, sandboxConsole);
	blockCodeGeneration(context);
	installQueueMicrotask(context);
	const queueMarker = installAttributionMarker(context, callerContext);
	injectErrorClasses(context);
	injectBindings(context, manifest, hostBindings, grantedCapabilities, callerContext, auditEmit);
	const shadowable = captureShadowable(context, manifest.bindings);
	const deprecations = new DeprecationChannel(options.onDeprecation);
	const handlerBudget = options.budgetHandlers ? fireBudget(pushInterruptFrame, cancellation) : undefined;
	const hostFires = hostFireJobs(context, runtime, callerContext, pushInterruptFrame, timeoutMs, cancellation, options.onHookError);
	const clock: HandlerClock = drainingHandlers(handlerBudget ? UNTIMED : unbudgetedHandlerClock(timeoutMs, deprecations), hostFires, callerContext, queueMarker);
	injectHooks(context, manifest, grantedCapabilities, callerContext, clock);
	installHookErrorReporter(context, options.onHookError);
	const bus = installEventBus(context, manifest.events, grantedCapabilities, callerContext, clock, !options.hostEvents, options.onHookError);
	injectFragmentAPI(context, callerContext);
	injectExportsAPI(context);
	freezeHooksAndFragments(context, manifest);
	reportShadowedBindings(deprecations, replacedBindings(context, shadowable));
	sealGlobals(context, manifest);

	if (debugController) {
		injectDebugProbe(context, debugController);
	}


	const stalls = new Set<(failure: unknown) => void>();
	const asyncHost: AsyncHost = { drain: drainWithin, syncDepth: 0, pending: new Set() };
	asyncHosts.set(context, asyncHost);

	/**
	 * Drains the job queue in `lane` under a fresh budget: the continuations it runs belong to
	 * the call that queued them, so they are credited to that call's mod rather than to whichever
	 * call drains them. `owner`, when given, is the mod that called the async binding whose
	 * settling queued them; its frame is opened for the drain, so a continuation that outlives
	 * its call is still credited to that mod. A continuation stopped by its budget can never
	 * settle the call it belongs to, so every call still waiting is failed with the stop instead
	 * of waiting forever.
	 */
	function drainWithin(lane: CallerLane, owner?: string | null): void {
		if (isExhausted(context)) return;
		const popInterrupt = pushInterruptFrame(Date.now() + timeoutMs, cancellation);
		let drained;
		try {
			drained = callerContext.within(lane, () =>
				owner === undefined ? runPendingJobs(context, runtime) : callerContext.run(owner, () => runPendingJobs(context, runtime)),
			);
		} catch (error) {
			const failure = containFault(context, error);
			for (const stall of [...stalls]) stall(failure);
			return;
		} finally {
			popInterrupt();
		}
		if (drained.error) {
			const failure = readThrown(context, drained.error);
			if (drained.error.alive) drained.error.dispose();
			for (const stall of [...stalls]) stall(failure);
		}
	}

	/** Waits for a call's promise, or for a drain that stopped the continuation it waits on. */
	function untilSettled<T>(pending: Promise<T>): Promise<T> {
		let stall: (failure: unknown) => void = () => undefined;
		const stalled = new Promise<never>((_, reject) => {
			stall = reject;
		});
		stalls.add(stall);
		return Promise.race([pending, stalled]).finally(() => stalls.delete(stall));
	}

	/**
	 * Invokes an export and waits on what it returns. The invocation and the first drain of the
	 * job queue run back to back, before any other call can queue work, so everything that drain
	 * runs belongs to this call; an export awaiting an async binding resumes when it settles.
	 */
	async function invokeSuspendable(name: string, args: unknown[], owner: string | undefined): Promise<unknown> {
		const lane = callerContext.lane();
		const result = callInvokeExport(context, name, args, owner);
		if (result.error) {
			const errorObj = readThrown(context, result.error) as InvokeErrorDump;
			if (result.error.alive) result.error.dispose();
			throwInvokeFailure(errorObj, name);
		}
		const resolved = outcomeOf(context, result.value);
		if (result.value.alive) result.value.dispose();
		drainWithin(lane);
		let awaited;
		try {
			awaited = await untilSettled(resolved);
		} catch (failure) {
			if (failure instanceof Error) throw failure;
			throwInvokeFailure(failure as InvokeErrorDump, name);
		}
		if (awaited.error) {
			const errorObj = readThrown(context, awaited.error) as InvokeErrorDump;
			if (awaited.error.alive) awaited.error.dispose();
			throwInvokeFailure(errorObj, name);
		}
		const value = readAndRelease(context, awaited.value, crossingSite.export(name));
		return value;
	}

	function execute(code: string): ExecutionResult {
		if (cancellation?.cancelled) throw new CancellationError();
		const popInterrupt = pushInterruptFrame(Date.now() + timeoutMs, cancellation);
		const start = performance.now();
		let result;
		asyncHost.syncDepth++;
		try {
			result = context.evalCode(code, "xript-script.js");
		} finally {
			asyncHost.syncDepth--;
			popInterrupt();
		}
		const duration_ms = performance.now() - start;

		if (result.error) {
			const errorObj = readThrown(context, result.error);
			result.error.dispose();
			throwFromError(errorObj, timeoutMs, cancellation);
		}

		refusePromiseResult(context, result.value);
		const value = readExecuteResult(context, pushInterruptFrame, result.value, timeoutMs, cancellation);
		return { value, duration_ms };
	}

	async function debugExecute(code: string): Promise<ExecutionResult> {
		if (cancellation?.cancelled) throw new CancellationError();
		if (!debugController) {
			throw new DebugUnsupportedError("no debug session is attached to this runtime");
		}
		const { code: instrumented, breakableLines } = instrumentSource(code, debugController.probeNames);
		debugController.setBreakableLines("xript-script.js", breakableLines);
		const wrappedCode = `(async () => { ${instrumented}\n})()`;
		const start = performance.now();
		const lane = callerContext.lane();
		const result = await context.evalCodeAsync(wrappedCode, "xript-script.js");

		if (result.error) {
			const errorObj = readThrown(context, result.error);
			if (result.error.alive) result.error.dispose();
			throwFromError(errorObj, timeoutMs, cancellation);
		}

		const promiseHandle = result.value;
		const resolved = outcomeOf(context, promiseHandle);
		if (promiseHandle.alive) promiseHandle.dispose();
		drainWithin(lane);

		const awaited = await resolved;
		const duration_ms = performance.now() - start;

		if (awaited.error) {
			const errorObj = readThrown(context, awaited.error);
			if (awaited.error.alive) awaited.error.dispose();
			throwFromError(errorObj, timeoutMs, cancellation);
		}

		const value = readAndRelease(context, awaited.value);
		debugController.session.resume();
		return { value, duration_ms };
	}

	function debugSession(): DebugSession | null {
		return debugController ? debugController.session : null;
	}

	async function evaluateModule(modName: string, code: string): Promise<string[]> {
		if (cancellation?.cancelled) throw new CancellationError();

		for (const { specifier, dynamic } of findImportSpecifiers(code)) {
			if (dynamic) throw new ImportDeniedError(specifier);
			resolveLibrary(specifier);
		}

		const park = hostClock ? new Park() : undefined;
		const popInterrupt = pushInterruptFrame(Date.now() + timeoutMs, cancellation, park);
		const evaluate = async (): Promise<QuickJSHandle> => {
			const lane = callerContext.lane();
			const result = await context.evalCodeAsync(code, `xript-mod-${modName}.js`, { type: "module" });
			if (result.error) {
				const errorObj = readThrown(context, result.error) as { message?: string } | undefined;
				if (result.error.alive) result.error.dispose();
				throw new ModEntryError(modName, errorObj?.message || String(errorObj));
			}

			const resolved = outcomeOf(context, result.value);
			if (result.value.alive) result.value.dispose();
			drainWithin(lane);
			const awaited = await resolved;
			if (awaited.error) {
				const errorObj = readThrown(context, awaited.error) as { message?: string } | undefined;
				if (awaited.error.alive) awaited.error.dispose();
				throw new ModEntryError(modName, errorObj?.message || String(errorObj));
			}
			return awaited.value;
		};
		let namespace: QuickJSHandle;
		try {
			namespace = park ? await callerContext.runAsync(callerContext.current(), evaluate, park) : await evaluate();
		} finally {
			popInterrupt();
		}

		return harvestModuleExports(context, namespace, modName);
	}

	async function executeAsync(code: string): Promise<ExecutionResult> {
		if (cancellation?.cancelled) throw new CancellationError();
		const wrappedCode = `(async () => { ${code}\n})()`;
		const popInterrupt = pushInterruptFrame(Date.now() + timeoutMs, cancellation);
		const start = performance.now();
		const lane = callerContext.lane();
		let result;
		try {
			result = context.evalCode(wrappedCode, "xript-script.js");
		} finally {
			popInterrupt();
		}

		if (result.error) {
			const errorObj = readThrown(context, result.error);
			if (result.error.alive) result.error.dispose();
			throwFromError(errorObj, timeoutMs, cancellation);
		}

		const promiseHandle = result.value;
		const resolved = outcomeOf(context, promiseHandle);
		if (promiseHandle.alive) promiseHandle.dispose();
		drainWithin(lane);

		let awaited;
		try {
			awaited = await untilSettled(resolved);
		} catch (failure) {
			if (failure instanceof Error) throw failure;
			throwFromError(failure as { message?: string; name?: string }, timeoutMs, cancellation);
		}
		const duration_ms = performance.now() - start;

		if (awaited.error) {
			const errorObj = readThrown(context, awaited.error);
			if (awaited.error.alive) awaited.error.dispose();
			throwFromError(errorObj, timeoutMs, cancellation);
		}

		const value = readExecuteResult(context, pushInterruptFrame, awaited.value, timeoutMs, cancellation);
		return { value, duration_ms };
	}

	function invokeExport(name: string, args: unknown[], owner?: string, timeoutOverrideMs?: number, refusePromise: PromiseResultPolicy = false): unknown {
		if (cancellation?.cancelled) throw new CancellationError();
		const budgetMs = callTimeoutMs(timeoutOverrideMs);
		const popInterrupt = pushInterruptFrame(Date.now() + budgetMs, cancellation);
		if (refusePromise === true) asyncHost.syncDepth++;
		try {
			return callerContext.run(exportCaller(context, name, owner), () => {
				const value = invokeExportInContext(context, name, args, owner, refusePromise);
				const stopped = runQueuedJobs(context, runtime);
				if (stopped) throwFromError(stopped, budgetMs, cancellation);
				return value;
			});
		} catch (error) {
			throw interruptAsLimit(error, budgetMs, cancellation);
		} finally {
			if (refusePromise === true) asyncHost.syncDepth--;
			popInterrupt();
		}
	}

	async function invokeExportAsync(
		name: string,
		args: unknown[],
		owner?: string,
		timeoutOverrideMs?: number,
	): Promise<unknown> {
		if (cancellation?.cancelled) throw new CancellationError();
		const budgetMs = callTimeoutMs(timeoutOverrideMs);
		const park = hostClock ? new Park() : undefined;
		const popInterrupt = pushInterruptFrame(Date.now() + budgetMs, cancellation, park);
		try {
			return await callerContext.runAsync(
				exportCaller(context, name, owner),
				() => invokeSuspendable(name, args, owner),
				park,
			);
		} catch (error) {
			throw interruptAsLimit(error, budgetMs, cancellation);
		} finally {
			popInterrupt();
		}
	}

	/** Runs the queued promise jobs under a fresh budget, in the caller frame open now. */
	function runJobs(): void {
		const popInterrupt = pushInterruptFrame(Date.now() + timeoutMs, cancellation);
		let stopped;
		try {
			stopped = runQueuedJobs(context, runtime);
		} finally {
			popInterrupt();
		}
		if (stopped) throwFromError(stopped, timeoutMs, cancellation);
	}

	function setExportOwner(owner: string | null): void {
		setExportOwnerInContext(context, owner);
	}

	const hookLimitMs = (hookName: string) => () => callTimeoutMs(effectiveHooks(manifest)[hookName]?.limits?.timeout_ms);

	function fireHook(hookName: string, opts?: FireHookOptions): unknown[] {
		return runHookFire(
			callerContext,
			handlerBudget,
			hookLimitMs(hookName),
			(budgeted) => hostFires.run(hookSubject(hookName, opts), () => fireHookInContext(context, manifest, hookName, opts, budgeted, options.onHookError)),
			() => [],
		);
	}

	function fireHookAsync(hookName: string, opts?: FireHookOptions): Promise<unknown[]> {
		return runHookFire(
			callerContext,
			handlerBudget,
			hookLimitMs(hookName),
			(budgeted) => hostFires.run(hookSubject(hookName, opts), () => fireHookAsyncInContext(context, runtime, callerContext, manifest, hookName, opts, budgeted, options.onHookError, () => hostFires.drain(), fireRead(handlerBudget, hookLimitMs(hookName)()))),
			() => Promise.resolve([]),
		);
	}

	function fireFragmentHook(fragmentId: string, lifecycle: string, bindings?: Record<string, unknown>): RawFragmentOp[] {
		return fireFragmentHookInContext(context, fragmentId, lifecycle, bindings);
	}

	function releaseRetained(modName: string): number {
		return retained.releaseOwner(modName);
	}

	function dispose(): void {
		if (isExhausted(context)) {
			asyncHost.pending.clear();
			return;
		}
		bus.dispose();
		for (const deferred of asyncHost.pending) deferred.dispose();
		asyncHost.pending.clear();
		releaseConsoleSupport(context);
		releaseCallbackSupport(context);
		releaseInternals(context);
		releasePromiseWatches(context);
		context.dispose();
		runtime.dispose();
	}

	return containSurface(context, { execute, executeAsync, debugExecute, evaluateModule, invokeExport, invokeExportAsync, setExportOwner, runJobs, exportNames: (owner: string) => exportNamesInContext(context, owner), markModLoad: (owner: string) => markModLoad(context, bus, retained, owner), deprecations, fireHook, fireHookAsync, fireFragmentHook, ...(options.hostEvents ? refusedBusSurface(callerContext) : busSurface(context, runtime, bus, callerContext, options.onHookError, handlerBudget, callTimeoutMs(), hostFires)), debugSession, releaseRetained, dispose });
}
