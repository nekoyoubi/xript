//! Load-time mod diagnostics and the entry error policy.
//!
//! Held to `spec/mod-load-tests.json` by every runtime, so a diagnostic code
//! means the same thing whichever runtime raised it.

use std::collections::HashMap;
use std::sync::Arc;

use crate::manifest::FragmentDeclaration;

/// What `load_mod` does when a mod's entry cannot run: a script the host did
/// not supply, or one that throws while evaluating.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum EntryErrorPolicy {
    /// `load_mod` returns the error and the mod is not registered.
    #[default]
    Throw,
    /// The failure is recorded on [`crate::ModInstance::diagnostics`] and sent
    /// to the runtime's mod diagnostic sink, and the mod is registered without
    /// whatever its entry did not run. For a host that would rather boot with
    /// one broken mod than not boot at all.
    Report,
}

/// What `load_mod` does, once a mod's entry has run, about a fill that names
/// an export the entry never registered: a fragment handler, a hook fill, or a
/// command fill.
///
/// Unset (`RuntimeOptions::export_refs: None`), nothing is checked at load and
/// a dangling reference fails every later call; the runtime raises
/// `unchecked-export-ref` on its deprecation channel the first time it sees one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExportRefPolicy {
    /// `load_mod` returns [`XriptError::ModEntry`](crate::XriptError::ModEntry)
    /// naming the mod and every missing export, and the mod is not registered.
    Throw,
    /// Each dangling reference is a [`ModDiagnosticCode::MissingExport`]
    /// diagnostic on [`crate::ModInstance::diagnostics`], and the mod loads.
    Report,
}

/// What a load-time mod diagnostic reports.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ModDiagnosticCode {
    /// `entry` names a script the host did not supply.
    MissingEntryScript,
    /// Evaluating the entry failed.
    EntryFailed,
    /// A fragment's `source` is markup but `inline` is not `true`, so it was
    /// looked up as a file name and found nothing.
    MarkupSourceNotInline,
    /// A fragment's `source` names a file the host did not supply.
    MissingFragmentSource,
    /// A fragment declares handlers under the deprecated `events` key.
    /// Reported once per mod.
    DeprecatedEventsAlias,
    /// A fill names an export the mod's entry never registered. Raised under
    /// the export reference policy, once per reference.
    MissingExport,
    /// A classic entry script declares the same top-level function more than
    /// once, so the last one answers every call. Never refuses a load.
    DuplicateDeclaration,
}

impl ModDiagnosticCode {
    /// The code's spelling in the shared corpus and in the other runtimes.
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::MissingEntryScript => "missing-entry-script",
            Self::EntryFailed => "entry-failed",
            Self::MarkupSourceNotInline => "markup-source-not-inline",
            Self::MissingFragmentSource => "missing-fragment-source",
            Self::DeprecatedEventsAlias => "deprecated-events-alias",
            Self::MissingExport => "missing-export",
            Self::DuplicateDeclaration => "duplicate-declaration",
        }
    }
}

/// `Error` for an entry that did not run or a fill naming an export that does
/// not exist; `Warning` for a mod that loaded but likely not as its author
/// meant.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ModDiagnosticSeverity {
    Error,
    Warning,
}

impl ModDiagnosticSeverity {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Error => "error",
            Self::Warning => "warning",
        }
    }
}

/// A finding about a mod raised while loading it.
#[derive(Debug, Clone, PartialEq)]
pub struct ModDiagnostic {
    pub code: ModDiagnosticCode,
    pub severity: ModDiagnosticSeverity,
    /// The mod's `name`.
    pub mod_name: String,
    pub message: String,
    /// The entry script, for entry diagnostics.
    pub script: Option<String>,
    /// The fragment fill, for fragment diagnostics.
    pub fragment_id: Option<String>,
    /// The fill field the finding is about, e.g. `source`, `events`, or `handler`.
    pub field: Option<String>,
    /// The slot the fill targets, for `missing-export`.
    pub slot: Option<String>,
    /// The export the fill names, for `missing-export`.
    pub export: Option<String>,
    /// The declared name, for `duplicate-declaration`.
    pub name: Option<String>,
    /// The 1-based line of each declaration, for `duplicate-declaration`;
    /// empty otherwise.
    pub lines: Vec<usize>,
}

impl ModDiagnostic {
    /// A diagnostic carrying only its code, severity, mod, and message.
    pub(crate) fn new(
        code: ModDiagnosticCode,
        severity: ModDiagnosticSeverity,
        mod_name: &str,
        message: String,
    ) -> Self {
        Self {
            code,
            severity,
            mod_name: mod_name.to_string(),
            message,
            script: None,
            fragment_id: None,
            field: None,
            slot: None,
            export: None,
            name: None,
            lines: Vec::new(),
        }
    }
}

/// One place a fill names an export of its own mod.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ExportReference {
    pub slot: String,
    pub export: String,
    /// `handlers` or `events` on a fragment, `handler` on a hook or command.
    pub field: &'static str,
    pub fragment_id: Option<String>,
}

/// Every export reference a mod's fills make, in a fixed order shared by every
/// runtime: fragment handlers in fragment order (the effective list, so
/// `handlers` when both it and the deprecated `events` are present), then hook
/// fills, then command fills.
#[allow(deprecated)]
pub(crate) fn mod_export_references(
    fragments: &[FragmentDeclaration],
    hook_fills: &[crate::fragment::HookFillDecl],
    command_fills: &[crate::commands::CommandFill],
) -> Vec<ExportReference> {
    let mut references = Vec::new();
    for fragment in fragments {
        let field = if fragment.handlers.is_some() { "handlers" } else { "events" };
        for entry in fragment.resolved_handlers().into_iter().flatten() {
            references.push(ExportReference {
                slot: fragment.slot.clone(),
                export: entry.handler.clone(),
                field,
                fragment_id: Some(fragment.id.clone()),
            });
        }
    }
    for fill in hook_fills {
        references.push(ExportReference {
            slot: fill.hook.clone(),
            export: fill.handler.clone(),
            field: "handler",
            fragment_id: None,
        });
    }
    for fill in command_fills {
        references.push(ExportReference {
            slot: fill.slot.clone(),
            export: fill.handler.clone(),
            field: "handler",
            fragment_id: None,
        });
    }
    references
}

/// The `missing-export` diagnostic for one dangling reference.
pub(crate) fn missing_export_diagnostic(mod_name: &str, reference: &ExportReference) -> ModDiagnostic {
    let place = match reference.fragment_id {
        Some(ref id) => format!("fragment \"{id}\" in slot \"{}\"", reference.slot),
        None => format!("slot \"{}\"", reference.slot),
    };
    let mut diagnostic = ModDiagnostic::new(
        ModDiagnosticCode::MissingExport,
        ModDiagnosticSeverity::Error,
        mod_name,
        format!(
            "mod \"{mod_name}\" names export \"{}\" in {place}, but its entry never registered it",
            reference.export
        ),
    );
    diagnostic.slot = Some(reference.slot.clone());
    diagnostic.export = Some(reference.export.clone());
    diagnostic.field = Some(reference.field.to_string());
    diagnostic.fragment_id = reference.fragment_id.clone();
    diagnostic
}

/// The message a refused mod's error carries: the mod and each missing export,
/// once, in reference order.
pub(crate) fn missing_exports_message(mod_name: &str, missing: &[ExportReference]) -> String {
    let mut names: Vec<&str> = Vec::new();
    for reference in missing {
        if !names.contains(&reference.export.as_str()) {
            names.push(&reference.export);
        }
    }
    format!("mod \"{mod_name}\" names exports its entry never registered: {}", names.join(", "))
}

/// The `unchecked-export-ref` notice for the first dangling reference a
/// runtime sees, as `(message, replacement)`.
pub(crate) fn unchecked_export_ref_notice(mod_name: &str, export: &str) -> (String, &'static str) {
    (
        format!("mod \"{mod_name}\" names export \"{export}\", which its entry never registered, so every call to it fails"),
        "Set the export reference policy (exportRefs, export_refs, ExportRefs): throw refuses such a mod at load, report records each missing export on its diagnostics.",
    )
}

/// The `duplicate-declaration` diagnostic for one name a script declares more
/// than once.
pub(crate) fn duplicate_declaration_diagnostic(
    mod_name: &str,
    script: &str,
    name: &str,
    lines: Vec<usize>,
) -> ModDiagnostic {
    let listed = lines.iter().map(|line| line.to_string()).collect::<Vec<_>>().join(", ");
    let mut diagnostic = ModDiagnostic::new(
        ModDiagnosticCode::DuplicateDeclaration,
        ModDiagnosticSeverity::Warning,
        mod_name,
        format!(
            "entry script \"{script}\" of mod \"{mod_name}\" declares function \"{name}\" more than once at the top level (lines {listed}), so the last declaration answers every call, including calls written above it"
        ),
    );
    diagnostic.script = Some(script.to_string());
    diagnostic.name = Some(name.to_string());
    diagnostic.lines = lines;
    diagnostic
}

/// Receives every [`ModDiagnostic`] as it is raised, whatever the entry error
/// policy. A panicking sink is contained and does not change whether a mod loads.
pub type ModDiagnosticSink = Arc<dyn Fn(&ModDiagnostic) + Send + Sync>;

/// True when a fragment `source` reads as content rather than a file name:
/// markup that opens with a tag, or a JSON document (a JSML tree is a JSON
/// array).
pub fn looks_like_markup(source: &str) -> bool {
    let trimmed = source.trim();
    if trimmed.starts_with('<') {
        return true;
    }
    if !trimmed.starts_with('[') && !trimmed.starts_with('{') {
        return false;
    }
    serde_json::from_str::<serde_json::Value>(trimmed).is_ok()
}

/// The load-time findings a mod's fragment declarations raise against the
/// sources the host supplied, in declaration order: a non-inline `source` that
/// resolves to nothing, and the deprecated `events` alias, once per mod.
#[allow(deprecated)]
pub fn fragment_declaration_diagnostics(
    mod_name: &str,
    fragments: &[FragmentDeclaration],
    sources: &HashMap<String, String>,
) -> Vec<ModDiagnostic> {
    let mut diagnostics = Vec::new();
    let mut reported_events_alias = false;

    for fragment in fragments {
        if !fragment.inline.unwrap_or(false) && !sources.contains_key(&fragment.source) {
            let (code, message) = if looks_like_markup(&fragment.source) {
                (
                    ModDiagnosticCode::MarkupSourceNotInline,
                    format!(
                        "fragment \"{}\" of mod \"{mod_name}\" carries markup in \"source\" without \"inline\": true, so it was looked up as a file name, found nothing, and mounts empty; set \"inline\": true",
                        fragment.id
                    ),
                )
            } else {
                (
                    ModDiagnosticCode::MissingFragmentSource,
                    format!(
                        "fragment \"{}\" of mod \"{mod_name}\" names source \"{}\", which was not supplied in fragment_sources, so it mounts empty",
                        fragment.id, fragment.source
                    ),
                )
            };
            diagnostics.push(ModDiagnostic {
                fragment_id: Some(fragment.id.clone()),
                field: Some("source".into()),
                ..ModDiagnostic::new(code, ModDiagnosticSeverity::Warning, mod_name, message)
            });
        }

        if !reported_events_alias && fragment.events.is_some() {
            reported_events_alias = true;
            diagnostics.push(ModDiagnostic {
                fragment_id: Some(fragment.id.clone()),
                field: Some("events".into()),
                ..ModDiagnostic::new(
                    ModDiagnosticCode::DeprecatedEventsAlias,
                    ModDiagnosticSeverity::Warning,
                    mod_name,
                    format!(
                        "mod \"{mod_name}\" declares fragment handlers under the deprecated \"events\" key (first on fragment \"{}\"); rename it to \"handlers\"",
                        fragment.id
                    ),
                )
            });
        }
    }

    diagnostics
}

/// Hands a diagnostic to the host's sink, containing a panic so a broken sink
/// cannot change whether a mod loads.
pub(crate) fn send(sink: Option<&ModDiagnosticSink>, diagnostic: &ModDiagnostic) {
    if let Some(sink) = sink {
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| sink(diagnostic)));
    }
}
