import type { QuickJSWASMModule } from "quickjs-emscripten-core";
import type { SyncVariant, AsyncVariant } from "./quickjs-loader.js";
import {
	DEFAULT_TIMEOUT_MS,
	createSandboxSync,
	createSandboxAsync,
	CancellationToken,
	type HostBindings,
	type HostFunction,
	type HostNamespace,
	type SandboxOptions,
	type ExecutionResult,
	type FireHookOptions,
	type FragmentOp,
	type ConsoleHandler,
	type LogSeverity,
	type AuditEvent,
	type HardLimits,
	missingBindingNames,
	PROMISE_RESULT,
	type PromiseResultPolicy,
} from "./sandbox.js";
import { ASYNC_HANDLER_ERROR, asyncHandlerMessage, deliverHookError, type HookErrorListener, type UnhandledRejectionListener } from "./hook-errors.js";
import {
	validateModManifest,
	validateModAgainstApp,
	createModInstance,
	modEntryScripts,
	modEntryExports,
	modEntryFormat,
	type ModManifest,
	type ModEntry,
	type ExportDeclaration,
	type ModInstance,
	type FragmentInstance,
	type FragmentUpdateResult,
	type FragmentHandler,
	type FragmentHandlerDeclaration,
	type FragmentEvent,
	type FragmentEventDeclaration,
	type FragmentDeclaration,
	type SlotDeclaration,
	type HookFill,
	normalizeModFills,
	ModManifestValidationError,
	BUILTIN_PROFILES,
} from "./fragment.js";
import { finalizeOps, type FragmentDiagnosticListener, type RuntimeDiagnostic } from "./ops.js";
import { resolveExtends, type ManifestLoader } from "./extends.js";
import { grantedSatisfies } from "./capabilities.js";
import { resolveSlotContributions, type SlotContribution } from "./slots.js";
import { resolveRole as resolveRoleImpl, resolveRoleAll as resolveRoleAllImpl, type RoleResolution } from "./roles.js";
import {
	mergeCommandArgs,
	resolveCommand as resolveCommandImpl,
	resolveCommands as resolveCommandsImpl,
	resolveCommandsAll as resolveCommandsAllImpl,
	type ResolvedCommand,
} from "./commands.js";
import type { DebugOptions, DebugSession } from "./debug-types.js";

export { QUICKJS_CORE_VERSION, QuickJSVariantMismatchError } from "./quickjs-loader.js";
export { MissingBindingsError, HostEventsError } from "./errors.js";
export type { CallbackFailure, ExpiredCause, RetainFailure } from "./errors.js";
export type { RetainedCallback } from "./retained.js";
export type { XriptCallback } from "./callbacks.js";
export { AmbiguousExportError, BindingError, CallbackError, RetainError, CapabilityDeniedError, CommandInputError, ExecutionLimitError, EngineStackExhaustedError, CancellationError, InvokeError, ModEntryError, MissingEntryScriptError, ImportDeniedError, CommonJSDetectedError, ModuleUnsupportedError, LibraryUnavailableError, LibraryRegistrationError } from "./errors.js";
export { ModManifestValidationError } from "./fragment.js";
export { CancellationToken } from "./sandbox.js";
export { resolveExtends } from "./extends.js";
export type { ManifestLoader } from "./extends.js";
export { satisfies, grantedSatisfies } from "./capabilities.js";
export { resolveSlotContributions } from "./slots.js";
export type { SlotContribution } from "./slots.js";
export { resolveRole, resolveRoleAll } from "./roles.js";
export type { RoleResolution } from "./roles.js";
export {
	COMMAND_ID_PATTERN,
	mergeCommandArgs,
	resolveCommand,
	resolveCommands,
	resolveCommandsAll,
} from "./commands.js";
export type { CommandFill, ResolvedCommand } from "./commands.js";
export {
	COMMAND_SLOT_ACCEPT,
	HOOK_SLOT_ACCEPT,
	ROLE_SLOT_ACCEPT,
	RESERVED_SLOT_ACCEPTS,
	isCommandSlot,
	isHookSlot,
	isRoleSlot,
	slotKindForFill,
} from "./slot-kinds.js";
export type { SlotKind } from "./slot-kinds.js";
export type {
	DebugOptions,
	DebugSession,
	DebugFidelity,
	SourceBreakpoint,
	Breakpoint,
	StackFrame,
	Scope,
	Variable,
	StoppedEvent,
	StoppedReason,
	ScopeName,
} from "./debug-types.js";
export { DEBUG_THREAD_ID, DebugUnsupportedError } from "./debug-types.js";
export type {
	CapabilityPrompt,
	CapabilityPromptMod,
	CapabilityRisk,
	RequestedScope,
	PromptState,
	InstallDescriptor,
	InstallSource,
	InstallSourceType,
	DiscoveryResult,
	DiscoveredMod,
} from "./shapes.js";
export type { HostBindings, HostFunction, HostNamespace, HostAccessor, ExecutionResult, FireHookOptions, FragmentOp, FragmentOpName, RawFragmentOp, ConsoleHandler, LogSeverity, AuditEvent, AuditDecision, HardLimits } from "./sandbox.js";
export { withCaller } from "./with-caller.js";
export type { HostCallInfo, CallerAwareFunction } from "./with-caller.js";
export type { EmitResult } from "./event-bus.js";
export type { Deprecation, DeprecationCode, DeprecationHandler } from "./deprecations.js";
import type { DeprecationHandler } from "./deprecations.js";
export type { ModManifest, ModEntry, ExportDeclaration, ModInstance, FragmentInstance, FragmentUpdateResult, FragmentHandler, FragmentHandlerDeclaration, FragmentEvent, FragmentEventDeclaration, FragmentDeclaration, SlotDeclaration, ModContributions, ProviderRole, NodeRef, FragmentContentType, FragmentTree, FragmentNode, FragmentElement, PropValue, FormatProfile, FragmentDiagnostic, FragmentOptions, FragmentRepeat, RepeatKey, RepeatMode, RepeatPatchOp, RepeatSite, RepeatState, FragmentBinding, FragmentCondition, BoundTree, ModInstanceOptions, ModManifestIssue, NormalizedMod, HookFill } from "./fragment.js";
export type { FragmentText, SanitizedFragment } from "@xriptjs/sanitize";
export type { SyncVariant } from "./quickjs-sync.js";
export type { AsyncVariant } from "./quickjs-async.js";
export { modEntryScripts, modEntryExports, modEntryFormat } from "./fragment.js";
export { looksLikeMarkup } from "./mod-diagnostics.js";
export type { EntryErrorPolicy, ExportRefPolicy, ModDiagnostic, ModDiagnosticCode, ModDiagnosticListener } from "./mod-diagnostics.js";
export type { HookError, HookErrorKind, HookErrorListener, UnhandledRejection, UnhandledRejectionListener } from "./hook-errors.js";
export { FragmentFormatError, FragmentSanitizeError, createFragmentInstance, createModInstance, normalizeModFills, sanitizeSource, processTree, parseNodeRef, TREE_CONTRACT_VERSION, BUILTIN_PROFILES, DEFAULT_URI_SCHEMES, DEFAULT_URI_SCHEME_SET, PROHIBITED_URI_SCHEMES, URI_SCHEME_NAME_PATTERN } from "./fragment.js";
export { treeToHtml, treeToJsml } from "@xriptjs/sanitize";
export { finalizeOps } from "./ops.js";
export {
	runFragmentApplierConformance,
	createConformanceDom,
	normalizeJsml,
	ConformanceDocument,
	ConformanceNode,
	ConformanceElement,
	ConformanceText,
	ConformanceClassList,
} from "./applier-conformance.js";
export type {
	FragmentApplierCase,
	FragmentApplierAdapter,
	FragmentDomApplier,
	FragmentApplierFailure,
	FragmentApplierReport,
	FragmentApplierConformanceOptions,
} from "./applier-conformance.js";
export { FRAGMENT_APPLIER_CASES } from "./applier-cases.js";
export type { RuntimeDiagnostic, RuntimeDiagnosticCode, FragmentDiagnosticListener } from "./ops.js";

/** The host manifest a runtime was created from, as `XriptRuntime.manifest` exposes it. */
export interface Manifest {
	xript: string;
	name: string;
	version?: string;
	bindings?: Record<string, unknown>;
	hooks?: Record<string, unknown>;
	capabilities?: Record<string, unknown>;
	limits?: {
		timeout_ms?: number;
		memory_mb?: number;
		max_stack_depth?: number;
	};
	slots?: SlotDeclaration[];
	events?: HostEventDeclaration[];
	formats?: Record<string, unknown>;
	vocabularies?: Record<string, unknown>;
}

/** One entry of the events catalogue, as the manifest declares it or `declareEvent` adds it. */
export interface HostEventDeclaration {
	id: string;
	description: string;
	payload?: unknown;
	capability?: string;
	/** Who may emit it: the host only (the default) or mods as well. */
	emit?: "host" | "mods";
	/** The id is a family shape whose `<segment>`s vary, with no generic form. */
	pattern?: boolean;
	/** Companion shapes emitted alongside this generic event, carrying the subject's id. */
	addressed?: string[];
	/** The payload's top-level keys, which a subscription's `match` may name. */
	keys?: string[];
}

export interface ModLoadOptions {
	fragmentSources?: Record<string, string>;
}

export { ManifestValidationError } from "./errors.js";
import {
	MissingBindingsError, ManifestValidationError, CapabilityDeniedError, CommandInputError, ModuleUnsupportedError, AmbiguousExportError,
	CancellationError, ModEntryError, MissingEntryScriptError, CommonJSDetectedError, ImportDeniedError,
	LibraryUnavailableError, BindingError, ExecutionLimitError, InvokeError } from "./errors.js";
import {
	suppliedSource,
	modExportReferences,
	missingExportDiagnostic,
	missingExportsMessage,
	uncheckedExportRefNotice,
	duplicateDeclarationDiagnostic,
	varOverBindingMessage,
	varOverBuiltinMessage,
	PROTECTED_BUILTINS,
	type EntryErrorPolicy,
	type ExportRefPolicy,
	type ModDiagnostic,
	type ModDiagnosticListener,
} from "./mod-diagnostics.js";
import { assertNoCommonJS } from "./module-support.js";
import { tokenize, duplicateDeclarations, topLevelVarAssignments } from "./entry-scan.js";
import type { CommandFill } from "./commands.js";

/**
 * A host-supplied argument check. Returns the problems it found; an empty or absent result
 * means the arguments are acceptable. Only called for commands that declare an `input`.
 */
export type CommandInputValidator = (
	input: unknown,
	args: Record<string, unknown>,
	command: ResolvedCommand,
) => string[] | null | undefined | void;

export interface RuntimeOptions {
	hostBindings: HostBindings;
	capabilities?: string[];
	libraries?: Record<string, string>;
	console?: ConsoleHandler;
	audit?: (event: AuditEvent) => void;
	hardLimits?: HardLimits;
	cancellation?: CancellationToken;
	rolePreferences?: Record<string, string>;
	/** Preferred owning mod, keyed by command id or by command slot id, for bare-id lookups. */
	commandPreferences?: Record<string, string>;
	/**
	 * Optional argument checking at invoke. The runtime bundles no JSON Schema validator; a
	 * host that wants full `input` validation passes its own predicate.
	 */
	validateInput?: CommandInputValidator;
	debug?: DebugOptions;
	/**
	 * Promotes an unknown node under the built-in HTML vocabulary from a reported warning
	 * to a load failure. HTML's tag surface is open, so the default drops-and-reports; a
	 * host that wants the closed contract opts in.
	 */
	strictHtmlVocabulary?: boolean;
	/**
	 * Refuse to construct the runtime when the manifest declares a binding the host did not
	 * supply, instead of installing a stub that throws only once a mod calls it.
	 *
	 * Off by default: a host may under-supply deliberately (a feature-flagged binding, a surface
	 * still being built). The missing set is always available as `missingBindings` whether or not
	 * this is set, so the drift is visible either way.
	 */
	strictBindings?: boolean;
	/** Push channel for sanitization findings, including the ones raised at op time. */
	onFragmentDiagnostic?: FragmentDiagnosticListener;
	/**
	 * Receives deprecation notices (`spec/deprecations.md`). Each code is delivered at most once
	 * per runtime; without a handler it warns once on `console.warn`.
	 */
	onDeprecation?: DeprecationHandler;
	/**
	 * Runs every hook and event fire under the script timeout (a hook's own `limits.timeout_ms`
	 * where it declares one), a fresh budget per fire. A fire that overruns throws the
	 * execution-limit error. Off by default: handlers run without a budget.
	 */
	budgetHandlers?: boolean;
	/**
	 * Host events mode, for a host that runs its own event bus. The manifest's top-level `events`
	 * binding becomes the script-visible `events` global in place of the built-in bus, installed,
	 * gated, and sealed like any other binding. Construction throws a `HostEventsError` when the
	 * manifest declares no such binding. A manifest `events` catalogue is allowed and is wired to
	 * no script-visible bus. The built-in
	 * bus's host API (`emit`, `declareEvent`, `cancelOwned`) serves no script in this mode and
	 * throws a `HostEventsError`. Off by default.
	 */
	hostEvents?: boolean;
	/**
	 * Whether time spent in host code counts against `timeout_ms`. `false` stops charging a call
	 * for the time inside a synchronous host binding (less the script the binding calls back
	 * into) and for the time an async invocation spends parked on an async binding's promise;
	 * each live budget moves back by that much, so only the script's own running time spends it.
	 * A script that never stops is still stopped. Defaults to `true`, which counts wall-clock time.
	 */
	countHostTime?: boolean;
	/**
	 * What `loadMod` does when a mod's entry cannot run (a script that was not supplied, or
	 * one that throws). Defaults to `"throw"`. `"report"` records the failure on
	 * `ModInstance.diagnostics` and loads the mod anyway, for a host that would rather boot
	 * with one broken mod than not boot.
	 */
	entryErrors?: EntryErrorPolicy;
	/**
	 * Checks, once a mod's entry has run, that every export its fills name (fragment
	 * handlers, hook fills, command fills) was registered. `"throw"` refuses such a mod with a
	 * `ModEntryError` naming each missing export; `"report"` records a `missing-export`
	 * diagnostic per dangling reference and loads it. Unset, nothing is checked at load, and
	 * the first dangling reference raises `unchecked-export-ref` on the deprecation channel.
	 */
	exportRefs?: ExportRefPolicy;
	/**
	 * Push channel for load-time mod findings (`ModDiagnostic`), raised under either entry
	 * error policy. The same findings land on `ModInstance.diagnostics`.
	 */
	onModDiagnostic?: ModDiagnosticListener;
	/**
	 * Receives every handler failure the runtime swallows: a hook handler or hook fill that threw
	 * (or whose promise rejected under `fireHookAsync`), an `events` subscriber that threw, and a
	 * fragment lifecycle handler that threw. A hook handler whose promise a synchronous fire
	 * cannot await is reported too, as an `AsyncHandlerError`. The fire's results are the same
	 * with or without it; a listener that throws changes nothing. Held to
	 * `spec/hook-error-tests.json`.
	 */
	onHookError?: HookErrorListener;
	/**
	 * Unhandled promise rejections inside the sandbox. The QuickJS-WASM build this runtime runs
	 * on exposes no rejection tracker, so this sink is never called; setting it warns once on
	 * the console handler at creation. See `spec/hooks.md`.
	 */
	onUnhandledRejection?: UnhandledRejectionListener;
}

export interface XriptRuntime {
	readonly manifest: Manifest;
	execute(code: string): ExecutionResult;
	executeAsync(code: string): Promise<ExecutionResult>;
	debugExecute(code: string): Promise<ExecutionResult>;
	invokeExport(name: string, args: unknown[]): unknown;
	invokeExportAsync(name: string, args: unknown[]): Promise<unknown>;
	/**
	 * Invokes an export inside one named mod's own namespace. Gated by that mod's own
	 * declaration, so a second mod declaring the same name cannot weaken the gate.
	 */
	invokeModExport(mod: string, name: string, args: unknown[]): unknown;
	invokeModExportAsync(mod: string, name: string, args: unknown[]): Promise<unknown>;
	/**
	 * Fires a hook. A handler that returns a promise cannot be awaited here: its result reads as
	 * `undefined` and `onHookError` hears an `AsyncHandlerError`. Use {@link fireHookAsync} to
	 * await it.
	 */
	fireHook(hookName: string, options?: FireHookOptions): unknown[];
	/**
	 * {@link fireHook}, awaiting each handler's and each hook fill's promise before reading it.
	 * Handlers still run in order within the fire; a promise that rejects reads as `undefined`.
	 */
	fireHookAsync(hookName: string, options?: FireHookOptions): Promise<unknown[]>;
	fireFragmentHook(fragmentId: string, lifecycle: string, bindings?: Record<string, unknown>): FragmentOp[];
	/**
	 * Emits an event to its subscribers. A subscriber that returns a promise cannot be awaited
	 * here: its result reads as `undefined` and `onHookError` hears an `AsyncHandlerError`. Use
	 * {@link emitAsync} to await it.
	 */
	emit(eventId: string, payload?: unknown): unknown[];
	/**
	 * {@link emit}, awaiting each subscriber's promise before reading it. Subscribers still run in
	 * order within the emit; a promise that rejects reads as `undefined`.
	 */
	emitAsync(eventId: string, payload?: unknown): Promise<unknown[]>;
	/**
	 * Cancels every event subscription `modId` holds and returns how many there were. For
	 * re-running one mod's scripts without unloading it; `null` clears unattributed listeners.
	 */
	cancelOwned(modId: string | null): number;
	/**
	 * Adds an event to the catalogue while the runtime is live. The entry takes the manifest's
	 * `events` shape; once declared it can be subscribed to, emitted, and described. Throws a
	 * `BindingError` for a malformed entry or an id already declared by someone else.
	 */
	declareEvent(entry: HostEventDeclaration): HostEventDeclaration;
	loadMod(modManifest: unknown, options?: ModLoadOptions): ModInstance;
	loadModAsync(modManifest: unknown, options?: ModLoadOptions): Promise<ModInstance>;
	resolveSlot(slotId: string): SlotContribution[];
	resolveSlotSingle(slotId: string): SlotContribution | null;
	resolveRole(role: string): RoleResolution | null;
	resolveRoleAll(role: string): RoleResolution[];
	/** The commands a host should offer for a slot, with the slot's cardinality applied. */
	resolveCommands(slotId: string): ResolvedCommand[];
	/** Every command filled into a slot, ordered, with cardinality ignored. */
	resolveCommandsAll(slotId: string): ResolvedCommand[];
	/** Looks a command up by bare id or a `mod:id` qualified id. */
	resolveCommand(ref: string): ResolvedCommand | null;
	/**
	 * Runs a command: bound arguments overlaid by the caller's, then the handler invoked
	 * inside its declaring mod's own export namespace, behind that export's capability
	 * gate. A throwing handler propagates -- a user-triggered action that fails says so.
	 */
	/**
	 * The deadline that governs a call into a fill of this slot, after the slot's
	 * own `limits`, the manifest's, and the embedder's ceiling have been applied.
	 * A host routing long work needs to know the budget it is routing under.
	 */
	effectiveSlotTimeoutMs(slotId: string): number;
	/**
	 * Bindings the manifest declares that the host did not supply, fully qualified and sorted.
	 * Each is installed as a stub that throws when called, so this is the drift between the
	 * contract a mod author reads and the surface the host actually wired.
	 */
	readonly missingBindings: readonly string[];
	invokeCommand(command: ResolvedCommand, callArgs?: Record<string, unknown> | null): unknown;
	invokeCommandAsync(command: ResolvedCommand, callArgs?: Record<string, unknown> | null): Promise<unknown>;
	debugSession(): DebugSession | null;
	/**
	 * Releases every retained callback the named mod supplied, as unloading the mod does, and
	 * returns how many it released. Calling one afterwards fails with reason `released`.
	 */
	releaseRetained(modName: string): number;
	/** Releases the sandbox, every retained callback with it. */
	dispose(): void;
}

export interface XriptFactory {
	createRuntime(manifest: unknown, options: RuntimeOptions): XriptRuntime;
}

/**
 * `slots` must be an array of `{ id, accepts }` declarations. An object keyed by slot id is the
 * likeliest wrong shape, and without this check it surfaces later as an iteration error inside
 * hook injection that names neither `slots` nor the shape it wanted. Pinned by
 * `spec/manifest-shape-tests.json`.
 */
function slotShapeIssues(slots: unknown): Array<{ path: string; message: string }> {
	if (slots === undefined) return [];
	if (!Array.isArray(slots)) {
		return [{ path: "/slots", message: "'slots' must be an array of { id, accepts } slot declarations, not an object or other value" }];
	}
	const issues: Array<{ path: string; message: string }> = [];
	slots.forEach((slot, index) => {
		const s = slot as { id?: unknown; accepts?: unknown } | null;
		const wellFormed =
			typeof s === "object" &&
			s !== null &&
			!Array.isArray(s) &&
			typeof s.id === "string" &&
			Array.isArray(s.accepts) &&
			s.accepts.every((entry) => typeof entry === "string");
		if (!wellFormed) {
			issues.push({
				path: `/slots/${index}`,
				message: "each 'slots' entry must be an object { id, accepts } with a string 'id' and an array of strings 'accepts'",
			});
		}
	});
	return issues;
}

const TYPED_ENTRY_ERRORS = [
	ModEntryError,
	CommonJSDetectedError,
	ImportDeniedError,
	LibraryUnavailableError,
	CapabilityDeniedError,
	BindingError,
	ExecutionLimitError,
];

/** An error that already says what went wrong, so an entry failure passes it through instead of wrapping it. */
function isTypedEntryError(err: unknown): err is Error {
	if (!(err instanceof Error)) return false;
	if (err.name === "ExecutionLimitError") return true;
	return TYPED_ENTRY_ERRORS.some((type) => err instanceof type);
}

function checkBasicStructure(manifest: unknown): Manifest {
	if (typeof manifest !== "object" || manifest === null) {
		throw new ManifestValidationError([{ path: "/", message: "manifest must be a non-null object" }]);
	}

	const m = manifest as Record<string, unknown>;

	const issues: Array<{ path: string; message: string }> = [];

	if (typeof m.xript !== "string" || m.xript.length === 0) {
		issues.push({ path: "/xript", message: "required field 'xript' must be a non-empty string" });
	}

	if (typeof m.name !== "string" || m.name.length === 0) {
		issues.push({ path: "/name", message: "required field 'name' must be a non-empty string" });
	}

	if (m.bindings !== undefined && (typeof m.bindings !== "object" || m.bindings === null)) {
		issues.push({ path: "/bindings", message: "'bindings' must be an object" });
	}

	if (m.hooks !== undefined && (typeof m.hooks !== "object" || m.hooks === null)) {
		issues.push({ path: "/hooks", message: "'hooks' must be an object" });
	}

	if (m.capabilities !== undefined && (typeof m.capabilities !== "object" || m.capabilities === null)) {
		issues.push({ path: "/capabilities", message: "'capabilities' must be an object" });
	}

	if (m.limits !== undefined) {
		if (typeof m.limits !== "object" || m.limits === null) {
			issues.push({ path: "/limits", message: "'limits' must be an object" });
		} else {
			const limits = m.limits as Record<string, unknown>;
			if (limits.timeout_ms !== undefined && (typeof limits.timeout_ms !== "number" || limits.timeout_ms <= 0)) {
				issues.push({ path: "/limits/timeout_ms", message: "'timeout_ms' must be a positive number" });
			}
			if (limits.memory_mb !== undefined && (typeof limits.memory_mb !== "number" || limits.memory_mb <= 0)) {
				issues.push({ path: "/limits/memory_mb", message: "'memory_mb' must be a positive number" });
			}
		}
	}

	issues.push(...slotShapeIssues(m.slots));

	if (issues.length > 0) {
		throw new ManifestValidationError(issues);
	}

	return manifest as Manifest;
}

import type { SandboxResult } from "./sandbox.js";

function buildRuntime(
	m: Manifest,
	sandbox: SandboxResult,
	grantedCapabilities: Set<string>,
	options: RuntimeOptions,
): XriptRuntime {
	const rolePreferences = options.rolePreferences;
	const loadedMods: ModInstance[] = [];
	const slots = m.slots || [];
	const missingBindings = missingBindingNames(
		m.bindings as Record<string, never> | undefined,
		options.hostBindings as Record<string, unknown> | undefined,
	);
	if (options.strictBindings && missingBindings.length > 0) {
		throw new MissingBindingsError(missingBindings);
	}
	const exportCapabilities = new Map<string, Map<string, string | undefined>>();
	const exportOwners = new Map<string, string[]>();
	const hookFillRegistry: HookFill[] = [];
	const reportedHookFillDenials = new Set<string>();
	const fragmentOptions = {
		formats: m.formats,
		vocabularies: m.vocabularies,
		strictHtmlVocabulary: options.strictHtmlVocabulary,
	};

	function emitFragmentDiagnostics(mod: ModInstance): void {
		if (!options.onFragmentDiagnostic) return;
		for (const fragment of mod.fragments) {
			for (const diagnostic of fragment.diagnostics) {
				options.onFragmentDiagnostic({ ...diagnostic, fragmentId: fragment.id });
			}
		}
	}

	const entryErrors: EntryErrorPolicy = options.entryErrors ?? "throw";

	function sendModDiagnostic(diagnostic: ModDiagnostic): void {
		const listener = options.onModDiagnostic;
		if (!listener) return;
		try {
			listener(diagnostic);
		} catch {
			// a throwing listener never changes whether a mod loads
		}
	}

	function emitModDiagnostics(mod: ModInstance): void {
		for (const diagnostic of mod.diagnostics) sendModDiagnostic(diagnostic);
	}

	function recordModDiagnostic(mod: ModInstance, diagnostic: ModDiagnostic): void {
		mod.diagnostics.push(diagnostic);
		sendModDiagnostic(diagnostic);
	}

	/**
	 * Checks every entry script is supplied before any of them runs, so a mod never half-runs
	 * because its second script is missing. Returns the error for the first missing script.
	 */
	function missingEntryScript(
		mod: ModInstance,
		scripts: string[],
		sources: Record<string, string>,
	): Error | null {
		let first: Error | null = null;
		for (const script of scripts) {
			if (suppliedSource(sources, script) !== undefined) continue;
			const error = new MissingEntryScriptError(mod.name, script);
			recordModDiagnostic(mod, {
				code: "missing-entry-script",
				severity: "error",
				mod: mod.name,
				script,
				message: error.message,
			});
			first ??= error;
		}
		return first;
	}

	/**
	 * Records an entry that threw. A bare engine error becomes a `ModEntryError` naming the
	 * mod; a typed xript error keeps its type. A cancellation and a module entry on a sandbox
	 * that cannot evaluate modules are host decisions, not mod failures, and always propagate.
	 */
	function entryFailure(mod: ModInstance, script: string, err: unknown): Error {
		if (err instanceof CancellationError || err instanceof ModuleUnsupportedError) throw err;
		const error = isTypedEntryError(err)
			? err
			: new ModEntryError(mod.name, err instanceof Error ? err.message : String(err));
		recordModDiagnostic(mod, {
			code: "entry-failed",
			severity: "error",
			mod: mod.name,
			script,
			message: error.message,
		});
		return error;
	}

	const bindingRoots = new Set(Object.keys(m.bindings ?? {}));
	const readOnlyRoots = new Set([...bindingRoots, ...PROTECTED_BUILTINS]);

	/**
	 * The load-time scan of one classic entry script, before it runs: a duplicate-declaration
	 * warning per top-level function declared twice, and a refusal when a top-level `var`
	 * assigns over a host binding or one of the runtime's own globals, which sloppy mode would
	 * otherwise drop without a word.
	 */
	function scanScriptEntry(mod: ModInstance, script: string, code: string): void {
		const tokens = tokenize(code);
		for (const { name, lines } of duplicateDeclarations(tokens)) {
			recordModDiagnostic(mod, duplicateDeclarationDiagnostic(mod.name, script, name, lines));
		}
		const redeclared = topLevelVarAssignments(tokens).find((name) => readOnlyRoots.has(name));
		if (redeclared !== undefined) throw new ModEntryError(mod.name, bindingRoots.has(redeclared) ? varOverBindingMessage(redeclared) : varOverBuiltinMessage(redeclared));
	}

	function recordExports(mod: ModInstance): void {
		(mod as { exports: readonly string[] }).exports = Object.freeze(sandbox.exportNames(mod.name));
	}

	/**
	 * Checks every export the mod's fills name against what its entry registered, under the
	 * export reference policy. Returns the error to throw under `"throw"`.
	 */
	function checkExportRefs(mod: ModInstance, hookFills: HookFill[], commandFills: CommandFill[]): Error | null {
		const registered = new Set(mod.exports);
		const missing = modExportReferences(mod.fragments.map((fragment) => fragment.declaration), hookFills, commandFills)
			.filter((reference) => !registered.has(reference.export));
		if (missing.length === 0) return null;
		const policy = options.exportRefs;
		if (policy === undefined) {
			const notice = uncheckedExportRefNotice(mod.name, missing[0].export);
			sandbox.deprecations.raise("unchecked-export-ref", notice.message, notice.replacement);
			return null;
		}
		for (const reference of missing) recordModDiagnostic(mod, missingExportDiagnostic(mod.name, reference));
		return policy === "throw" ? new ModEntryError(mod.name, missingExportsMessage(mod.name, missing)) : null;
	}

	function fragmentProfile(fragmentId: string) {
		for (const mod of loadedMods) {
			for (const fragment of mod.fragments) {
				if (fragment.id === fragmentId) return fragment.profile;
			}
		}
		return BUILTIN_PROFILES["text/html"];
	}

	function fireFragmentHook(
		fragmentId: string,
		lifecycle: string,
		bindings?: Record<string, unknown>,
	): FragmentOp[] {
		const raw = sandbox.fireFragmentHook(fragmentId, lifecycle, bindings);
		const listener = options.onFragmentDiagnostic;
		return finalizeOps(
			raw,
			fragmentProfile(fragmentId),
			listener ? (diagnostic: RuntimeDiagnostic) => listener({ ...diagnostic, fragmentId }) : undefined,
		);
	}

	function hookFillArgs(data: unknown): unknown[] {
		if (data === undefined) return [];
		if (typeof data === "object" && data !== null && !Array.isArray(data)) return Object.values(data);
		return [data];
	}

	function fireHookWithFills(hookName: string, fireOptions?: FireHookOptions): unknown[] {
		const results = sandbox.fireHook(hookName, fireOptions);
		if (fireOptions?.phase) return results;
		for (const fill of hookFillRegistry) {
			if (fill.hook !== hookName) continue;
			const denied = deniedCapability(fill.mod, fill.handler);
			if (denied !== undefined) {
				auditHookFillDenial(fill.mod, fill.handler, hookName, denied);
				results.push(undefined);
				continue;
			}
			try {
				const value = invokeModExport(fill.mod, fill.handler, hookFillArgs(fireOptions?.data), slotTimeoutMs(hookName), "mark");
				if (value === PROMISE_RESULT) {
					reportHookFillError(hookName, fill.mod, { name: ASYNC_HANDLER_ERROR, message: asyncHandlerMessage(hookName, "fireHookAsync()") });
					results.push(undefined);
				} else {
					results.push(value);
				}
			} catch (error) {
				reportHookFillError(hookName, fill.mod, error);
				results.push(undefined);
			}
		}
		return results;
	}

	async function fireHookAsyncWithFills(hookName: string, fireOptions?: FireHookOptions): Promise<unknown[]> {
		const results = await sandbox.fireHookAsync(hookName, fireOptions);
		if (fireOptions?.phase) return results;
		for (const fill of hookFillRegistry) {
			if (fill.hook !== hookName) continue;
			const denied = deniedCapability(fill.mod, fill.handler);
			if (denied !== undefined) {
				auditHookFillDenial(fill.mod, fill.handler, hookName, denied);
				results.push(undefined);
				continue;
			}
			try {
				results.push(await sandbox.invokeExportAsync(fill.handler, hookFillArgs(fireOptions?.data), fill.mod, slotTimeoutMs(hookName)));
			} catch (error) {
				reportHookFillError(hookName, fill.mod, error);
				results.push(undefined);
			}
		}
		return results;
	}

	/** Reports a hook fill whose export threw, or whose promise a synchronous fire could not read. */
	function reportHookFillError(hook: string, mod: string, error: unknown): void {
		if (!options.onHookError) return;
		const failure = (error instanceof InvokeError && error.thrown ? error.thrown : error) as { name?: unknown; message?: unknown; stack?: unknown } | null;
		const isObject = typeof failure === "object" && failure !== null;
		deliverHookError(options.onHookError, {
			kind: "hook",
			id: hook,
			phase: null,
			mod,
			name: isObject && typeof failure.name === "string" ? failure.name : "Error",
			message: isObject ? (typeof failure.message === "string" ? failure.message : "") : String(error),
			stack: isObject && typeof failure.stack === "string" ? failure.stack : null,
		});
	}

	function auditHookFillDenial(mod: string, handler: string, hook: string, capability: string): void {
		const audit = options.audit;
		if (!audit) return;
		const key = JSON.stringify([mod, handler, hook]);
		if (reportedHookFillDenials.has(key)) return;
		reportedHookFillDenials.add(key);
		try {
			audit({ binding: handler, capability, at: Date.now(), decision: "denied", mod, hook });
		} catch {
			// fire-and-forget: a throwing audit sink never breaks hook dispatch
		}
	}

	function declaredOwner(name: string): string | undefined {
		const owners = exportOwners.get(name);
		if (owners === undefined || owners.length === 0) return undefined;
		if (owners.length > 1) throw new AmbiguousExportError(name, owners);
		return owners[0];
	}

	function deniedCapability(mod: string, name: string): string | undefined {
		const capability = exportCapabilities.get(mod)?.get(name);
		if (capability && !grantedSatisfies(grantedCapabilities, capability)) return capability;
		return undefined;
	}

	function gateModExport(mod: string, name: string): void {
		const capability = deniedCapability(mod, name);
		if (capability !== undefined) {
			throw new CapabilityDeniedError(name, capability);
		}
	}

	function gateExport(name: string): string | undefined {
		const owner = declaredOwner(name);
		if (owner !== undefined) gateModExport(owner, name);
		return owner;
	}

	/**
	 * The effective argument object for a command call, checked where the host asked for
	 * checking. Bound arguments lose to the caller's on a conflicting key: bound values are
	 * overridable defaults, which is what makes parameterized command variants work.
	 */
	function commandArgs(command: ResolvedCommand, callArgs?: Record<string, unknown> | null): Record<string, unknown> {
		const effective = mergeCommandArgs(command.args, callArgs);
		const validate = options.validateInput;
		if (validate && command.input !== undefined) {
			const problems = validate(command.input, effective, command);
			if (Array.isArray(problems) && problems.length > 0) {
				throw new CommandInputError(command.qualifiedId, problems);
			}
		}
		return effective;
	}

	function invokeModExport(mod: string, name: string, args: unknown[], timeoutOverrideMs?: number, refusePromise: PromiseResultPolicy = false): unknown {
		gateModExport(mod, name);
		return sandbox.invokeExport(name, args, mod, timeoutOverrideMs, refusePromise);
	}

	/**
	 * The timeout governing calls into a slot's fills: the slot's own
	 * `limits.timeout_ms` where it declares one, otherwise `undefined` to mean
	 * "use the manifest-wide budget". A slot may raise it as well as lower it;
	 * the host declares both, so neither direction is an escalation.
	 */
	function slotTimeoutMs(slotId: string): number | undefined {
		return slots.find((slot) => slot.id === slotId)?.limits?.timeout_ms;
	}

	/**
	 * The deadline that governs a call into a fill of `slotId`: the slot's own
	 * `limits.timeout_ms` where it declares one, the manifest's otherwise, the
	 * schema default where neither does, clamped by the embedder's ceiling.
	 * Held to `spec/slot-limit-tests.json` by every runtime.
	 */
	function effectiveSlotTimeoutMs(slotId: string): number {
		const base = m.limits?.timeout_ms ?? DEFAULT_TIMEOUT_MS;
		const requested = slotTimeoutMs(slotId) ?? base;
		const hard = options.hardLimits?.timeout_ms;
		return hard === undefined ? requested : Math.min(requested, hard);
	}

	function registerExportCapabilities(modName: string, entry: ModManifest["entry"]): void {
		const own = exportCapabilities.get(modName) ?? new Map<string, string | undefined>();
		exportCapabilities.set(modName, own);
		for (const [exportName, decl] of Object.entries(modEntryExports(entry))) {
			own.set(exportName, decl.capability);
			const owners = exportOwners.get(exportName) ?? [];
			if (!owners.includes(modName)) owners.push(modName);
			exportOwners.set(exportName, owners);
		}
	}

	return {
		manifest: m,
		execute: (code) => sandbox.callerContext.run(null, () => sandbox.execute(code)),
		executeAsync: (code) => sandbox.callerContext.run(null, () => sandbox.executeAsync(code)),
		debugExecute: sandbox.debugExecute,
		debugSession: sandbox.debugSession,
		invokeExport(name: string, args: unknown[]): unknown {
			const owner = gateExport(name);
			return sandbox.invokeExport(name, args, owner, undefined, true);
		},
		invokeExportAsync(name: string, args: unknown[]): Promise<unknown> {
			const owner = gateExport(name);
			return sandbox.invokeExportAsync(name, args, owner);
		},
		invokeModExport(mod: string, name: string, args: unknown[]): unknown {
			return invokeModExport(mod, name, args, undefined, true);
		},
		invokeModExportAsync(mod: string, name: string, args: unknown[]): Promise<unknown> {
			gateModExport(mod, name);
			return sandbox.invokeExportAsync(name, args, mod);
		},
		fireHook: fireHookWithFills,
		fireHookAsync: fireHookAsyncWithFills,
		fireFragmentHook,
		emit: sandbox.emit,
		emitAsync: sandbox.emitAsync,
		cancelOwned: sandbox.cancelOwned,
		declareEvent: (entry: HostEventDeclaration) => sandbox.declareEvent(entry) as HostEventDeclaration,

		loadMod(modManifest: unknown, modOptions?: ModLoadOptions): ModInstance {
			const { manifest: normalized, hookFills, dataFills, commandFills } = normalizeModFills(modManifest, slots, grantedCapabilities);
			const validated = validateModManifest(normalized);
			const issues = validateModAgainstApp(validated, slots, grantedCapabilities, m.formats ?? null, m.vocabularies ?? null);
			if (issues.length > 0) {
				throw new ModManifestValidationError(issues);
			}
			const sources = modOptions?.fragmentSources || {};
			const mod = createModInstance(validated, sources, { ...fragmentOptions, dataFills, commandFills });
			emitFragmentDiagnostics(mod);
			emitModDiagnostics(mod);

			if (modEntryFormat(validated.entry) === "module") {
				throw new ModuleUnsupportedError();
			}

			registerExportCapabilities(validated.name, validated.entry);

			const scripts = modEntryScripts(validated.entry);
			const load = sandbox.markModLoad(validated.name);
			try {
				let failure: Error | null = missingEntryScript(mod, scripts, sources);
				if (failure === null) {
					sandbox.setExportOwner(validated.name);
					try {
						for (const script of scripts) {
							try {
								const code = suppliedSource(sources, script) as string;
								assertNoCommonJS(code);
								scanScriptEntry(mod, script, code);
								sandbox.callerContext.run(validated.name, () => {
									sandbox.execute(code);
									sandbox.runJobs();
								});
							} catch (err) {
								failure = entryFailure(mod, script, err);
								break;
							}
						}
					} finally {
						sandbox.setExportOwner(null);
					}
					recordExports(mod);
				}
				if (failure !== null && entryErrors === "throw") throw failure;
				if (failure === null) {
					const refused = checkExportRefs(mod, hookFills, commandFills);
					if (refused !== null) throw refused;
				}
			} catch (error) {
				load.refuse();
				throw error;
			}
			load.keep();

			hookFillRegistry.push(...hookFills);
			loadedMods.push(mod);
			return mod;
		},

		async loadModAsync(modManifest: unknown, modOptions?: ModLoadOptions): Promise<ModInstance> {
			const { manifest: normalized, hookFills, dataFills, commandFills } = normalizeModFills(modManifest, slots, grantedCapabilities);
			const validated = validateModManifest(normalized);
			const issues = validateModAgainstApp(validated, slots, grantedCapabilities, m.formats ?? null, m.vocabularies ?? null);
			if (issues.length > 0) {
				throw new ModManifestValidationError(issues);
			}
			const sources = modOptions?.fragmentSources || {};
			const mod = createModInstance(validated, sources, { ...fragmentOptions, dataFills, commandFills });
			emitFragmentDiagnostics(mod);
			emitModDiagnostics(mod);
			const format = modEntryFormat(validated.entry);

			registerExportCapabilities(validated.name, validated.entry);

			const scripts = modEntryScripts(validated.entry);
			const load = sandbox.markModLoad(validated.name);
			try {
				let failure: Error | null = missingEntryScript(mod, scripts, sources);
				if (failure === null) {
					sandbox.setExportOwner(validated.name);
					try {
						for (const script of scripts) {
							try {
								const code = suppliedSource(sources, script) as string;
								assertNoCommonJS(code);
								if (format === "module") {
									await sandbox.callerContext.runAsync(validated.name, () => sandbox.evaluateModule(validated.name, code));
								} else {
									scanScriptEntry(mod, script, code);
									sandbox.callerContext.run(validated.name, () => {
										sandbox.execute(code);
										sandbox.runJobs();
									});
								}
							} catch (err) {
								failure = entryFailure(mod, script, err);
								break;
							}
						}
					} finally {
						sandbox.setExportOwner(null);
					}
					recordExports(mod);
				}
				if (failure !== null && entryErrors === "throw") throw failure;
				if (failure === null) {
					const refused = checkExportRefs(mod, hookFills, commandFills);
					if (refused !== null) throw refused;
				}
			} catch (error) {
				load.refuse();
				throw error;
			}
			load.keep();

			hookFillRegistry.push(...hookFills);
			loadedMods.push(mod);
			return mod;
		},

		resolveSlot(slotId: string): SlotContribution[] {
			return resolveSlotContributions(slotId, loadedMods, slots);
		},

		resolveSlotSingle(slotId: string): SlotContribution | null {
			const ordered = resolveSlotContributions(slotId, loadedMods, slots);
			return ordered.length > 0 ? ordered[0] : null;
		},

		resolveRole(role: string): RoleResolution | null {
			return resolveRoleImpl(role, loadedMods, rolePreferences);
		},

		resolveRoleAll(role: string): RoleResolution[] {
			return resolveRoleAllImpl(role, loadedMods);
		},

		resolveCommands(slotId: string): ResolvedCommand[] {
			return resolveCommandsImpl(slotId, loadedMods, slots);
		},

		resolveCommandsAll(slotId: string): ResolvedCommand[] {
			return resolveCommandsAllImpl(slotId, loadedMods);
		},

		resolveCommand(ref: string): ResolvedCommand | null {
			return resolveCommandImpl(ref, loadedMods, slots, options.commandPreferences);
		},

		effectiveSlotTimeoutMs(slotId: string): number {
			return effectiveSlotTimeoutMs(slotId);
		},

		missingBindings,

		invokeCommand(command: ResolvedCommand, callArgs?: Record<string, unknown> | null): unknown {
			return invokeModExport(
				command.mod,
				command.handler,
				[commandArgs(command, callArgs)],
				effectiveSlotTimeoutMs(command.slot),
				true,
			);
		},

		invokeCommandAsync(command: ResolvedCommand, callArgs?: Record<string, unknown> | null): Promise<unknown> {
			const effective = commandArgs(command, callArgs);
			gateModExport(command.mod, command.handler);
			return sandbox.invokeExportAsync(
				command.handler,
				[effective],
				command.mod,
				effectiveSlotTimeoutMs(command.slot),
			);
		},

		releaseRetained: sandbox.releaseRetained,
		dispose: sandbox.dispose,
	};
}

/**
 * Options for {@link initXript}.
 */
export interface XriptInitOptions {
	/**
	 * The QuickJS WASM build to run mods on. Defaults to `@jitl/quickjs-singlefile-browser-release-sync`
	 * under the `browser` export condition and `@jitl/quickjs-wasmfile-release-sync` everywhere else.
	 *
	 * Any `@jitl/quickjs-*-sync` variant works, provided it is published at exactly
	 * {@link QUICKJS_CORE_VERSION}; a mismatch throws {@link QuickJSVariantMismatchError} at init.
	 */
	variant?: SyncVariant;
}

/**
 * Options for {@link initXriptAsync}.
 */
export interface XriptAsyncInitOptions {
	/**
	 * The asyncify QuickJS WASM build to run mods on. Defaults to
	 * `@jitl/quickjs-singlefile-browser-release-asyncify` under the `browser` export condition and
	 * `@jitl/quickjs-wasmfile-release-asyncify` everywhere else. The same exact-version rule as
	 * {@link XriptInitOptions.variant} applies.
	 */
	variant?: AsyncVariant;
}

export async function initXript(options?: XriptInitOptions): Promise<XriptFactory> {
	const { loadSync } = await import("#quickjs-sync");
	const quickjs: QuickJSWASMModule = await loadSync(options?.variant);

	return {
		createRuntime(manifest: unknown, options: RuntimeOptions): XriptRuntime {
			const m = checkBasicStructure(manifest);
			const grantedCapabilities = new Set(options.capabilities || []);

			const sandbox = createSandboxSync(quickjs, {
				manifest: m as SandboxOptions["manifest"],
				hostBindings: options.hostBindings,
				capabilities: options.capabilities,
				libraries: options.libraries,
				console: options.console,
				audit: options.audit,
				hardLimits: options.hardLimits,
				cancellation: options.cancellation,
				debug: options.debug,
				onDeprecation: options.onDeprecation,
				budgetHandlers: options.budgetHandlers,
				hostEvents: options.hostEvents,
				countHostTime: options.countHostTime,
				onHookError: options.onHookError,
				onUnhandledRejection: options.onUnhandledRejection,
			});

			return buildRuntime(m, sandbox, grantedCapabilities, options);
		},
	};
}

export async function initXriptAsync(initOptions?: XriptAsyncInitOptions): Promise<{
	createRuntime(manifest: unknown, options: RuntimeOptions): Promise<XriptRuntime>;
}> {
	return {
		async createRuntime(manifest: unknown, options: RuntimeOptions): Promise<XriptRuntime> {
			const m = checkBasicStructure(manifest);
			const grantedCapabilities = new Set(options.capabilities || []);

			const sandbox = await createSandboxAsync({
				manifest: m as SandboxOptions["manifest"],
				hostBindings: options.hostBindings,
				capabilities: options.capabilities,
				libraries: options.libraries,
				console: options.console,
				audit: options.audit,
				hardLimits: options.hardLimits,
				cancellation: options.cancellation,
				debug: options.debug,
				onDeprecation: options.onDeprecation,
				budgetHandlers: options.budgetHandlers,
				hostEvents: options.hostEvents,
				countHostTime: options.countHostTime,
				onHookError: options.onHookError,
				onUnhandledRejection: options.onUnhandledRejection,
			}, initOptions?.variant);

			return buildRuntime(m, sandbox, grantedCapabilities, options);
		},
	};
}
