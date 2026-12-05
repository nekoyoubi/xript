import type { FragmentDeclaration } from "./fragment.js";

/**
 * What a load-time mod diagnostic reports. Held to `spec/mod-load-tests.json` by every
 * runtime, so a code means the same thing whichever runtime raised it.
 *
 * - `missing-entry-script`: `entry` names a script the host did not supply
 * - `entry-failed`: evaluating the entry threw (a top-level throw, a refused import, a
 *   module whose exports could not be read)
 * - `markup-source-not-inline`: a fragment's `source` is markup, but `inline` is not
 *   `true`, so it was looked up as a file name and found nothing
 * - `missing-fragment-source`: a fragment's `source` names a file the host did not supply
 * - `deprecated-events-alias`: a fragment declares handlers under the deprecated `events`
 *   key; reported once per mod
 * - `missing-export`: a fill names an export the mod's entry never registered; raised under
 *   the export reference policy, once per reference
 * - `duplicate-declaration`: a classic entry script declares the same top-level function
 *   more than once, so the last one answers every call; never refuses a load
 */
export type ModDiagnosticCode =
	| "missing-entry-script"
	| "entry-failed"
	| "markup-source-not-inline"
	| "missing-fragment-source"
	| "deprecated-events-alias"
	| "missing-export"
	| "duplicate-declaration";

/** A finding about a mod raised while loading it. */
export interface ModDiagnostic {
	code: ModDiagnosticCode;
	/**
	 * `error` for an entry that did not run or a fill naming an export that does not exist;
	 * `warning` for a mod that loaded but likely not as its author meant.
	 */
	severity: "error" | "warning";
	/** The mod's `name`. */
	mod: string;
	message: string;
	/** The entry script, for entry diagnostics. */
	script?: string;
	/** The fragment fill, for fragment diagnostics. */
	fragmentId?: string;
	/** The fill field the finding is about, e.g. `source`, `events`, or `handler`. */
	field?: string;
	/** The slot the fill targets, for `missing-export`. */
	slot?: string;
	/** The export the fill names, for `missing-export`. */
	export?: string;
	/** The declared name, for `duplicate-declaration`. */
	name?: string;
	/** The 1-based line of each declaration, for `duplicate-declaration`. */
	lines?: number[];
}

/** Receives every {@link ModDiagnostic} as it is raised, whatever the entry error policy. */
export type ModDiagnosticListener = (diagnostic: ModDiagnostic) => void;

/**
 * What `loadMod` does when a mod's entry cannot run: a script the host did not supply, or
 * one that throws while evaluating.
 *
 * - `throw` (the default): `loadMod` throws, and the mod is not registered
 * - `report`: the failure is recorded on `ModInstance.diagnostics` and sent to
 *   `onModDiagnostic`, and the mod is registered without whatever its entry did not run.
 *   This is for a host that would rather boot with one broken mod than not boot at all
 */
export type EntryErrorPolicy = "throw" | "report";

/**
 * What `loadMod` does, once a mod's entry has run, about a fill that names an export the
 * entry never registered: a fragment handler, a hook fill, or a command fill.
 *
 * - `throw`: `loadMod` throws a `ModEntryError` naming the mod and every missing export,
 *   and the mod is not registered
 * - `report`: each dangling reference is a `missing-export` diagnostic on
 *   `ModInstance.diagnostics`, and the mod loads
 *
 * Unset, nothing is checked at load and a dangling reference fails every later call; the
 * runtime raises `unchecked-export-ref` on its deprecation channel the first time it sees one.
 */
export type ExportRefPolicy = "throw" | "report";

/** One place a fill names an export of its own mod. */
export interface ExportReference {
	slot: string;
	export: string;
	/** The fill field naming it: `handlers` or `events` on a fragment, `handler` on a hook or command. */
	field: string;
	fragmentId?: string;
}

interface FragmentReferenceSource {
	id: string;
	slot: string;
	handlers?: { handler: string }[];
	events?: { handler: string }[];
}

/**
 * Every export reference a mod's fills make, in a fixed order shared by every runtime:
 * fragment handlers in fragment order (the effective list, so `handlers` when both it and
 * the deprecated `events` are present), then hook fills, then command fills.
 */
export function modExportReferences(
	fragments: readonly FragmentReferenceSource[],
	hookFills: readonly { hook: string; handler: string }[],
	commandFills: readonly { slot: string; handler: string }[],
): ExportReference[] {
	const references: ExportReference[] = [];
	for (const fragment of fragments) {
		const field = fragment.handlers !== undefined ? "handlers" : "events";
		for (const entry of fragment.handlers ?? fragment.events ?? []) {
			references.push({ slot: fragment.slot, export: entry.handler, field, fragmentId: fragment.id });
		}
	}
	for (const fill of hookFills) references.push({ slot: fill.hook, export: fill.handler, field: "handler" });
	for (const fill of commandFills) references.push({ slot: fill.slot, export: fill.handler, field: "handler" });
	return references;
}

/** The `missing-export` diagnostic for one dangling reference. */
export function missingExportDiagnostic(modName: string, reference: ExportReference): ModDiagnostic {
	const where = reference.fragmentId !== undefined ? `fragment "${reference.fragmentId}" in slot "${reference.slot}"` : `slot "${reference.slot}"`;
	return {
		code: "missing-export",
		severity: "error",
		mod: modName,
		slot: reference.slot,
		export: reference.export,
		field: reference.field,
		...(reference.fragmentId !== undefined ? { fragmentId: reference.fragmentId } : {}),
		message: `mod "${modName}" names export "${reference.export}" in ${where}, but its entry never registered it`,
	};
}

/** The message a refused mod's error carries: the mod and each missing export, once, in reference order. */
export function missingExportsMessage(modName: string, missing: readonly ExportReference[]): string {
	const names: string[] = [];
	for (const reference of missing) if (!names.includes(reference.export)) names.push(reference.export);
	return `mod "${modName}" names exports its entry never registered: ${names.join(", ")}`;
}

/** The `unchecked-export-ref` notice for the first dangling reference a runtime sees. */
export function uncheckedExportRefNotice(modName: string, exportName: string): { message: string; replacement: string } {
	return {
		message: `mod "${modName}" names export "${exportName}", which its entry never registered, so every call to it fails`,
		replacement: "Set the export reference policy (exportRefs, export_refs, ExportRefs): throw refuses such a mod at load, report records each missing export on its diagnostics.",
	};
}

/** The `duplicate-declaration` diagnostic for one name a script declares more than once. */
export function duplicateDeclarationDiagnostic(modName: string, script: string, name: string, lines: number[]): ModDiagnostic {
	return {
		code: "duplicate-declaration",
		severity: "warning",
		mod: modName,
		script,
		name,
		lines,
		message:
			`entry script "${script}" of mod "${modName}" declares function "${name}" more than once at the top level ` +
			`(lines ${lines.join(", ")}), so the last declaration answers every call, including calls written above it`,
	};
}

/** The message a top-level `var` over a host binding refuses the entry with. */
/** The runtime's own globals a top-level `var` may not assign over, as it may not a binding root. */
export const PROTECTED_BUILTINS: readonly string[] = ["console", "events", "xript", "hooks"];

/** The message a top-level `var` over one of {@link PROTECTED_BUILTINS} refuses the entry with. */
export function varOverBuiltinMessage(name: string): string {
	return `'${name}' is a runtime global and is read-only, and a top-level var cannot redeclare it`;
}

export function varOverBindingMessage(name: string): string {
	return `'${name}' is read-only: it is a host binding, and a top-level var cannot redeclare it`;
}

/**
 * True when a fragment `source` reads as content rather than a file name: markup that
 * opens with a tag, or a JSON document (a JSML tree is a JSON array).
 */
export function looksLikeMarkup(source: string): boolean {
	const trimmed = source.trim();
	if (trimmed.startsWith("<")) return true;
	if (!trimmed.startsWith("[") && !trimmed.startsWith("{")) return false;
	try {
		JSON.parse(trimmed);
		return true;
	} catch {
		return false;
	}
}

function hasSource(sources: Record<string, string>, key: string): boolean {
	return Object.prototype.hasOwnProperty.call(sources, key) && typeof sources[key] === "string";
}

/**
 * Looks a script or fragment file up in the host-supplied sources, by own key only. An
 * empty string is a supplied source with an empty body, not a missing one.
 */
export function suppliedSource(sources: Record<string, string>, key: string): string | undefined {
	return hasSource(sources, key) ? sources[key] : undefined;
}

/**
 * The load-time findings a mod's fragment declarations raise against the sources the host
 * supplied, in declaration order: a non-inline `source` that resolves to nothing, and the
 * deprecated `events` alias, once per mod.
 */
export function fragmentDeclarationDiagnostics(
	modName: string,
	fragments: readonly FragmentDeclaration[],
	sources: Record<string, string>,
): ModDiagnostic[] {
	const diagnostics: ModDiagnostic[] = [];
	let reportedEventsAlias = false;

	for (const fragment of fragments) {
		if (fragment.inline !== true && typeof fragment.source === "string" && !hasSource(sources, fragment.source)) {
			if (looksLikeMarkup(fragment.source)) {
				diagnostics.push({
					code: "markup-source-not-inline",
					severity: "warning",
					mod: modName,
					fragmentId: fragment.id,
					field: "source",
					message:
						`fragment "${fragment.id}" of mod "${modName}" carries markup in "source" without "inline": true, ` +
						`so it was looked up as a file name, found nothing, and mounts empty; set "inline": true`,
				});
			} else {
				diagnostics.push({
					code: "missing-fragment-source",
					severity: "warning",
					mod: modName,
					fragmentId: fragment.id,
					field: "source",
					message:
						`fragment "${fragment.id}" of mod "${modName}" names source "${fragment.source}", ` +
						`which was not supplied in fragmentSources, so it mounts empty`,
				});
			}
		}

		if (!reportedEventsAlias && fragment.events !== undefined) {
			reportedEventsAlias = true;
			diagnostics.push({
				code: "deprecated-events-alias",
				severity: "warning",
				mod: modName,
				fragmentId: fragment.id,
				field: "events",
				message:
					`mod "${modName}" declares fragment handlers under the deprecated "events" key ` +
					`(first on fragment "${fragment.id}"); rename it to "handlers"`,
			});
		}
	}

	return diagnostics;
}
