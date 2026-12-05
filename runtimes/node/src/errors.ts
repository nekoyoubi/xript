export class BindingError extends Error {
	public readonly binding: string;

	constructor(binding: string, message: string) {
		super(`${binding}(): ${message}`);
		this.name = "BindingError";
		this.binding = binding;
	}
}

/**
 * The deepest a value may nest, in containers, to cross the boundary in either direction.
 * Deeper, the crossing is refused with a message the binding names, instead of the engine
 * running out of stack.
 */
export const MAX_CROSSING_DEPTH = 2048;

/** The refusal message for a value nested past `MAX_CROSSING_DEPTH`. */
export const TOO_DEEP_MESSAGE = `a value nested deeper than ${MAX_CROSSING_DEPTH} levels cannot cross the host boundary`;

/** Thrown on the host when a value cannot cross the boundary; a binding call names itself in front of it. */
export class CrossingRefusal extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CrossingRefusal";
	}
}

export class CapabilityDeniedError extends Error {
	public readonly capability: string;
	public readonly binding: string;

	constructor(binding: string, capability: string) {
		super(
			`${binding}() requires the "${capability}" capability, which hasn't been granted to this script. Ask the app developer to enable it.`,
		);
		this.name = "CapabilityDeniedError";
		this.capability = capability;
		this.binding = binding;
	}
}

/**
 * Why a call to a script callback did not return a value: the script function threw, the
 * callback is not valid here (its binding call already returned, or a retained callback is
 * crossing into another runtime or mod), it returned a promise, the calling script ran out of
 * its execution budget, or the host released the retained callback.
 */
export type CallbackFailure = "threw" | "expired" | "promise" | "limit" | "released";

/** Why `expired` applies: the binding call ended, or a retained callback left its runtime or mod. */
export type ExpiredCause = "call" | "foreign";

/**
 * Thrown on the host when a callback a script passed to a binding cannot produce a value.
 * For `"threw"`, `message` is the script error's own message and `scriptError` carries its
 * name; letting this error escape the binding rethrows the original error into the script.
 */
export class CallbackError extends Error {
	public readonly binding: string;
	public readonly reason: CallbackFailure;
	public readonly scriptError?: { name?: string; message?: string };

	constructor(
		binding: string,
		reason: CallbackFailure,
		scriptError?: { name?: string; message?: string },
		expiredCause: ExpiredCause = "call",
	) {
		super(callbackFailureMessage(binding, reason, scriptError, expiredCause));
		this.name = "CallbackError";
		this.binding = binding;
		this.reason = reason;
		this.scriptError = scriptError;
	}
}

function callbackFailureMessage(
	binding: string,
	reason: CallbackFailure,
	scriptError: { name?: string; message?: string } | undefined,
	expiredCause: ExpiredCause,
): string {
	switch (reason) {
		case "threw":
			return scriptError?.message ?? "callback threw";
		case "expired":
			return expiredCause === "foreign"
				? `${binding}(): callback expired; a retained callback crosses back only into the runtime and mod that supplied it`
				: `${binding}(): callback expired; a callback passed to a binding can only be called while that binding call is running`;
		case "promise":
			return `${binding}(): callback returned a promise; callbacks passed to a binding are synchronous and must return a settled value`;
		case "limit":
			return `${binding}(): callback stopped by the calling script's execution limit`;
		case "released":
			return `${binding}(): callback released; the host released this retained callback`;
	}
}

/** Why `retain()` refused: the callback is not at a `retain` position, or the runtime is full. */
export type RetainFailure = "undeclared" | "limit";

/**
 * Thrown on the host when `retain()` refuses a callback: it was not found at a parameter or
 * field the manifest marks `"retain": true` (`undeclared`), or the runtime already holds
 * `limits.max_retained_callbacks` retained callbacks (`limit`).
 */
export class RetainError extends Error {
	public readonly binding: string;
	public readonly reason: RetainFailure;

	constructor(binding: string, reason: RetainFailure, limit?: number) {
		super(
			reason === "undeclared"
				? `${binding}(): callback cannot be retained; only a callback at a parameter or field the manifest marks "retain": true can be retained`
				: `${binding}(): callback cannot be retained; the runtime already holds max_retained_callbacks (${limit}) retained callbacks`,
		);
		this.name = "RetainError";
		this.binding = binding;
		this.reason = reason;
	}
}

export class ExecutionLimitError extends Error {
	public readonly limit: string;

	constructor(limit: string, message: string) {
		super(message);
		this.name = "ExecutionLimitError";
		this.limit = limit;
	}
}

export class CancellationError extends Error {
	constructor(message = "Script execution was cancelled by the host.") {
		super(message);
		this.name = "CancellationError";
	}
}

export class InvokeError extends Error {
	public readonly export: string;
	/** What the export threw or rejected with, when it failed that way. */
	public readonly thrown?: ThrownSummary;

	constructor(exportName: string, message: string, thrown?: ThrownSummary) {
		super(message);
		this.name = "InvokeError";
		this.export = exportName;
		if (thrown) this.thrown = thrown;
	}
}

/** A thrown value's `name`, `message`, and `stack`, read as the handler-failure sink reads one. */
export interface ThrownSummary {
	name: string;
	message: string;
	stack: string | null;
}

/**
 * Thrown when a bare export name is invoked but more than one loaded mod owns
 * that name. Mods each get their own export namespace, so the runtime refuses
 * to guess: call `invokeModExport(mod, name, args)` to name the owner.
 */
export class AmbiguousExportError extends Error {
	public readonly export: string;
	public readonly mods: string[];

	constructor(exportName: string, mods: string[]) {
		super(
			`export "${exportName}" is provided by more than one mod (${mods.map((m) => `"${m}"`).join(", ")}); ` +
			`call invokeModExport(mod, "${exportName}", args) to name the owner`,
		);
		this.name = "AmbiguousExportError";
		this.export = exportName;
		this.mods = mods;
	}
}

export class ManifestValidationError extends Error {
	public readonly issues: Array<{ path: string; message: string }>;

	constructor(issues: Array<{ path: string; message: string }>) {
		const summary = issues.map((i) => `  ${i.path}: ${i.message}`).join("\n");
		super(`Invalid xript manifest:\n${summary}`);
		this.name = "ManifestValidationError";
		this.issues = issues;
	}
}

export class ModEntryError extends Error {
	public readonly modName: string;

	constructor(modName: string, message: string) {
		super(message);
		this.name = "ModEntryError";
		this.modName = modName;
	}
}

/**
 * A mod's `entry` names a script the host did not supply. Loading such a mod used to
 * succeed and run nothing, so a typo in a script name looked exactly like a healthy mod
 * with an empty body.
 */
export class MissingEntryScriptError extends ModEntryError {
	public readonly script: string;

	constructor(modName: string, script: string) {
		super(
			modName,
			`mod "${modName}" names entry script "${script}", which was not supplied in fragmentSources`,
		);
		this.name = "MissingEntryScriptError";
		this.script = script;
	}
}

export class ImportDeniedError extends Error {
	public readonly specifier: string;

	constructor(specifier: string) {
		super(
			`import of "${specifier}" is not permitted; xript mods cannot import external modules (see security guarantee: no sandbox escape)`,
		);
		this.name = "ImportDeniedError";
		this.specifier = specifier;
	}
}

export class CommonJSDetectedError extends Error {
	public readonly artifact: string;

	constructor(artifact: string) {
		super(
			`CommonJS artifacts detected in mod entry (found: ${artifact}). ` +
				`xript mods must be authored as ES modules (entry.format: "module", top-level export) ` +
				`or as classic scripts using xript.exports.register — never CommonJS. ` +
				`Fix your tsconfig to emit ESM (module: "esnext", moduleResolution: "bundler"/"nodenext") ` +
				`or remove the require()/module.exports usage. ` +
				`See https://xript.dev/spec/modules/.`,
		);
		this.name = "CommonJSDetectedError";
		this.artifact = artifact;
	}
}

export class ModuleUnsupportedError extends Error {
	constructor(message = "module-format mods require the async sandbox") {
		super(message);
		this.name = "ModuleUnsupportedError";
	}
}

export class LibraryUnavailableError extends Error {
	public readonly specifier: string;

	constructor(specifier: string) {
		super(
			`library "${specifier}" is declared in the host manifest but no source was registered with the runtime; the host must supply it via the runtime's libraries option`,
		);
		this.name = "LibraryUnavailableError";
		this.specifier = specifier;
	}
}

export class LibraryRegistrationError extends Error {
	public readonly specifier: string;

	constructor(specifier: string, reason: string) {
		super(`library "${specifier}" failed registration: ${reason}`);
		this.name = "LibraryRegistrationError";
		this.specifier = specifier;
	}
}

/**
 * Thrown when a host-supplied validator rejects a command's effective arguments. The
 * runtimes ship no JSON Schema validator of their own — a host that wants full `input`
 * checking at invoke passes one in.
 */
export class CommandInputError extends Error {
	public readonly command: string;
	public readonly errors: string[];

	constructor(qualifiedId: string, errors: string[]) {
		super(`command "${qualifiedId}" was called with invalid arguments:\n${errors.map((e) => `  ${e}`).join("\n")}`);
		this.name = "CommandInputError";
		this.command = qualifiedId;
		this.errors = errors;
	}
}

/**
 * Raised at runtime construction under `strictBindings` when the manifest declares bindings the
 * host did not supply.
 */
export class MissingBindingsError extends Error {
	public readonly missing: string[];

	constructor(missing: string[]) {
		super(
			`the manifest declares ${missing.length} binding${missing.length === 1 ? "" : "s"} the host did not supply: ${missing.join(", ")}. ` +
				"Supply them, remove them from the manifest, or construct the runtime without `strictBindings` to install them as stubs that throw when called.",
		);
		this.name = "MissingBindingsError";
		this.missing = missing;
	}
}

/**
 * Raised under `hostEvents` when the runtime cannot honour host events mode: at construction
 * when the manifest declares no top-level `events` binding, and on a host call into the
 * built-in bus's API, which serves no script once the
 * host's own binding is `events`.
 */
export class HostEventsError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "HostEventsError";
	}
}
