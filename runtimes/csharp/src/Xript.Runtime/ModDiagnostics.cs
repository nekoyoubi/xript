using System.Text.Json;

namespace Xript.Runtime;

/// <summary>
/// What <see cref="XriptRuntime.LoadMod"/> does when a mod's entry cannot run: a script the
/// host did not supply, or one that throws while evaluating.
/// </summary>
public enum EntryErrorPolicy
{
    /// <summary><c>LoadMod</c> throws and the mod is not registered. The default.</summary>
    Throw,

    /// <summary>
    /// The failure is recorded on <see cref="ModInstance.Diagnostics"/> and sent to
    /// <see cref="RuntimeOptions.OnModDiagnostic"/>, and the mod is registered without whatever
    /// its entry did not run. For a host that would rather boot with one broken mod than not
    /// boot at all.
    /// </summary>
    Report,
}

/// <summary>
/// What <see cref="XriptRuntime.LoadMod"/> does, once a mod's entry has run, about a fill that
/// names an export the entry never registered: a fragment handler, a hook fill, or a command
/// fill. Set through <see cref="RuntimeOptions.ExportRefs"/>; unset checks nothing at load.
/// </summary>
public enum ExportRefPolicy
{
    /// <summary><c>LoadMod</c> throws a <see cref="ModEntryException"/> naming the mod and every missing export, and the mod is not registered.</summary>
    Throw,

    /// <summary>Each dangling reference is a <c>missing-export</c> diagnostic on <see cref="ModInstance.Diagnostics"/>, and the mod loads.</summary>
    Report,
}

/// <summary>The codes a load-time mod diagnostic carries. Held to <c>spec/mod-load-tests.json</c>.</summary>
public static class ModDiagnosticCodes
{
    /// <summary><c>entry</c> names a script the host did not supply.</summary>
    public const string MissingEntryScript = "missing-entry-script";

    /// <summary>Evaluating the entry failed.</summary>
    public const string EntryFailed = "entry-failed";

    /// <summary>
    /// A fragment's <c>source</c> is markup but <c>inline</c> is not true, so it was looked up as
    /// a file name and found nothing.
    /// </summary>
    public const string MarkupSourceNotInline = "markup-source-not-inline";

    /// <summary>A fragment's <c>source</c> names a file the host did not supply.</summary>
    public const string MissingFragmentSource = "missing-fragment-source";

    /// <summary>A fragment declares handlers under the deprecated <c>events</c> key. Reported once per mod.</summary>
    public const string DeprecatedEventsAlias = "deprecated-events-alias";

    /// <summary>A fill names an export the mod's entry never registered. Raised under the export reference policy, once per reference.</summary>
    public const string MissingExport = "missing-export";

    /// <summary>
    /// A classic entry script declares the same top-level function more than once, so the last
    /// declaration answers every call. Never refuses a load.
    /// </summary>
    public const string DuplicateDeclaration = "duplicate-declaration";
}

public enum ModDiagnosticSeverity
{
    /// <summary>An entry that did not run, or a fill naming an export that does not exist.</summary>
    Error,

    /// <summary>A mod that loaded, but likely not as its author meant.</summary>
    Warning,
}

/// <summary>A finding about a mod raised while loading it.</summary>
public sealed record ModDiagnostic(string Code, ModDiagnosticSeverity Severity, string Mod, string Message)
{
    /// <summary>The entry script, for entry diagnostics.</summary>
    public string? Script { get; init; }

    /// <summary>The fragment fill, for fragment diagnostics.</summary>
    public string? FragmentId { get; init; }

    /// <summary>The fill field the finding is about, e.g. <c>source</c>, <c>events</c>, or <c>handler</c>.</summary>
    public string? Field { get; init; }

    /// <summary>The slot the fill targets, for <c>missing-export</c>.</summary>
    public string? Slot { get; init; }

    /// <summary>The export the fill names, for <c>missing-export</c>.</summary>
    public string? Export { get; init; }

    /// <summary>The declared name, for <c>duplicate-declaration</c>.</summary>
    public string? Name { get; init; }

    /// <summary>The 1-based line of each declaration, for <c>duplicate-declaration</c>.</summary>
    public IReadOnlyList<int>? Lines { get; init; }
}

/// <summary>One place a fill names an export of its own mod.</summary>
internal sealed record ExportReference(string Slot, string Export, string Field, string? FragmentId);

public static class ModDiagnostics
{
    /// <summary>
    /// True when a fragment <c>source</c> reads as content rather than a file name: markup that
    /// opens with a tag, or a JSON document (a JSML tree is a JSON array).
    /// </summary>
    public static bool LooksLikeMarkup(string source)
    {
        var trimmed = source.Trim();
        if (trimmed.StartsWith('<')) return true;
        if (!trimmed.StartsWith('[') && !trimmed.StartsWith('{')) return false;
        try
        {
            using var _ = JsonDocument.Parse(trimmed);
            return true;
        }
        catch (JsonException)
        {
            return false;
        }
    }

    /// <summary>
    /// The load-time findings a mod's fragment declarations raise against the sources the host
    /// supplied, in declaration order: a non-inline <c>source</c> that resolves to nothing, and
    /// the deprecated <c>events</c> alias, once per mod.
    /// </summary>
    public static List<ModDiagnostic> ForFragments(
        string modName,
        IReadOnlyList<FragmentDeclaration> fragments,
        IReadOnlyDictionary<string, string>? sources)
    {
        var diagnostics = new List<ModDiagnostic>();
        var reportedEventsAlias = false;

        foreach (var fragment in fragments)
        {
            if (fragment.Inline != true && sources?.ContainsKey(fragment.Source) != true)
            {
                diagnostics.Add(LooksLikeMarkup(fragment.Source)
                    ? new ModDiagnostic(
                        ModDiagnosticCodes.MarkupSourceNotInline,
                        ModDiagnosticSeverity.Warning,
                        modName,
                        $"fragment \"{fragment.Id}\" of mod \"{modName}\" carries markup in \"source\" without \"inline\": true, so it was looked up as a file name, found nothing, and mounts empty; set \"inline\": true")
                    { FragmentId = fragment.Id, Field = "source" }
                    : new ModDiagnostic(
                        ModDiagnosticCodes.MissingFragmentSource,
                        ModDiagnosticSeverity.Warning,
                        modName,
                        $"fragment \"{fragment.Id}\" of mod \"{modName}\" names source \"{fragment.Source}\", which was not supplied in fragmentSources, so it mounts empty")
                    { FragmentId = fragment.Id, Field = "source" });
            }

#pragma warning disable CS0618 // reporting the deprecated alias is the point of this check
            if (!reportedEventsAlias && fragment.Events is not null)
#pragma warning restore CS0618
            {
                reportedEventsAlias = true;
                diagnostics.Add(new ModDiagnostic(
                    ModDiagnosticCodes.DeprecatedEventsAlias,
                    ModDiagnosticSeverity.Warning,
                    modName,
                    $"mod \"{modName}\" declares fragment handlers under the deprecated \"events\" key (first on fragment \"{fragment.Id}\"); rename it to \"handlers\"")
                { FragmentId = fragment.Id, Field = "events" });
            }
        }

        return diagnostics;
    }

    /// <summary>
    /// Every export reference a mod's fills make, in a fixed order shared by every runtime:
    /// fragment handlers in fragment order (the effective list, so <c>handlers</c> when both it
    /// and the deprecated <c>events</c> are present), then hook fills, then command fills.
    /// </summary>
    internal static List<ExportReference> ExportReferences(
        IReadOnlyList<FragmentDeclaration> fragments,
        IReadOnlyList<HookFillDecl> hookFills,
        IReadOnlyList<CommandFill> commandFills)
    {
        var references = new List<ExportReference>();
        foreach (var fragment in fragments)
        {
            var field = fragment.Handlers is not null ? "handlers" : "events";
            foreach (var entry in fragment.ResolveHandlers())
                references.Add(new ExportReference(fragment.Slot, entry.Handler, field, fragment.Id));
        }
        foreach (var fill in hookFills)
            references.Add(new ExportReference(fill.Hook, fill.Handler, "handler", null));
        foreach (var fill in commandFills)
            references.Add(new ExportReference(fill.Slot, fill.Handler, "handler", null));
        return references;
    }

    internal static ModDiagnostic MissingExport(string modName, ExportReference reference)
    {
        var where = reference.FragmentId is not null
            ? $"fragment \"{reference.FragmentId}\" in slot \"{reference.Slot}\""
            : $"slot \"{reference.Slot}\"";
        return new ModDiagnostic(
            ModDiagnosticCodes.MissingExport,
            ModDiagnosticSeverity.Error,
            modName,
            $"mod \"{modName}\" names export \"{reference.Export}\" in {where}, but its entry never registered it")
        {
            Slot = reference.Slot,
            Export = reference.Export,
            Field = reference.Field,
            FragmentId = reference.FragmentId,
        };
    }

    /// <summary>The message a refused mod's error carries: the mod and each missing export, once, in reference order.</summary>
    internal static string MissingExportsMessage(string modName, IEnumerable<ExportReference> missing) =>
        $"mod \"{modName}\" names exports its entry never registered: {string.Join(", ", missing.Select(r => r.Export).Distinct())}";

    internal static (string Message, string Replacement) UncheckedExportRefNotice(string modName, string exportName) => (
        $"mod \"{modName}\" names export \"{exportName}\", which its entry never registered, so every call to it fails",
        "Set the export reference policy (exportRefs, export_refs, ExportRefs): throw refuses such a mod at load, report records each missing export on its diagnostics.");

    internal static ModDiagnostic DuplicateDeclaration(string modName, string script, string name, IReadOnlyList<int> lines) =>
        new(
            ModDiagnosticCodes.DuplicateDeclaration,
            ModDiagnosticSeverity.Warning,
            modName,
            $"entry script \"{script}\" of mod \"{modName}\" declares function \"{name}\" more than once at the top level " +
            $"(lines {string.Join(", ", lines)}), so the last declaration answers every call, including calls written above it")
        {
            Script = script,
            Name = name,
            Lines = lines,
        };

    /// <summary>The message a top-level <c>var</c> over a host binding refuses the entry with.</summary>
    internal static string VarOverBindingMessage(string name) =>
        $"'{name}' is read-only: it is a host binding, and a top-level var cannot redeclare it";

    internal static string VarOverBuiltinMessage(string name) =>
        $"'{name}' is a runtime global and is read-only, and a top-level var cannot redeclare it";
}

/// <summary>
/// What a mod's <c>entry</c> means. A bare string names one script; an array names several,
/// evaluated in order; the object form <c>{ script, format, exports }</c> names one and may
/// declare exports and the <c>module</c> format. Every named script is looked up in the
/// fragment sources passed to <see cref="XriptRuntime.LoadMod"/>; a name with no source there
/// is a <see cref="MissingEntryScriptException"/>.
/// </summary>
public static class ModEntry
{
    /// <summary>The script names the entry asks the host to supply, in evaluation order.</summary>
    public static List<string> Scripts(JsonElement? entry)
    {
        var paths = new List<string>();
        if (entry is not { } value) return paths;

        switch (value.ValueKind)
        {
            case JsonValueKind.String:
                paths.Add(value.GetString()!);
                break;
            case JsonValueKind.Array:
                foreach (var item in value.EnumerateArray())
                    if (item.ValueKind == JsonValueKind.String)
                        paths.Add(item.GetString()!);
                break;
            case JsonValueKind.Object:
                if (value.TryGetProperty("script", out var script) && script.ValueKind == JsonValueKind.String)
                    paths.Add(script.GetString()!);
                break;
        }

        return paths;
    }

    /// <summary>
    /// How the entry is evaluated: <c>"module"</c> only when the object form says
    /// <c>format: "module"</c>, <c>"script"</c> for every other form.
    /// </summary>
    public static string Format(JsonElement? entry) =>
        entry is { ValueKind: JsonValueKind.Object } value
            && value.TryGetProperty("format", out var format)
            && format.ValueKind == JsonValueKind.String
            && format.GetString() == "module"
            ? "module"
            : "script";

    /// <summary>
    /// The exports the entry declares, keyed by export name. Only the object form declares
    /// exports; a bare string or array declares none.
    /// </summary>
    public static Dictionary<string, JsonElement> Exports(JsonElement? entry)
    {
        var exports = new Dictionary<string, JsonElement>();
        if (entry is { ValueKind: JsonValueKind.Object } value
            && value.TryGetProperty("exports", out var declared)
            && declared.ValueKind == JsonValueKind.Object)
        {
            foreach (var export in declared.EnumerateObject())
                exports[export.Name] = export.Value;
        }
        return exports;
    }
}
