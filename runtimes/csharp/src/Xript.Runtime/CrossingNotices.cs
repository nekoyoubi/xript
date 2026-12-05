namespace Xript.Runtime;

/// <summary>Where a value crossed the host boundary, as a crossing notice names it.</summary>
internal static class CrossingSite
{
    internal static string Argument(string binding) => $"passed to binding '{binding}'";
    internal static string Callback(string binding) => $"returned from a callback passed to binding '{binding}'";
    internal static string Execute() => "returned from execute()";
    internal static string Export(string name) => $"returned from export '{name}'";
    internal static string Hook(string name) => $"returned from a '{name}' hook handler";
    internal static string Event(string id) => $"returned from a '{id}' event subscriber";
    internal static string Answer(string binding) => $"returned from binding '{binding}'";
}

/// <summary>
/// Says, once per crossing site, that a value crossed the host boundary as less than it was: a
/// built-in whose contents live in internal slots (a <c>Map</c>, a <c>Set</c>, a typed array, ...)
/// arriving at the host as a plain object, or a callback marker in a binding's answer that names no
/// live function arriving in the sandbox as <c>undefined</c>. Each notice goes to the console
/// handler at warn severity; a handler that throws changes nothing.
/// </summary>
internal sealed class CrossingNotices
{
    private readonly ConsoleHandler _console;
    private readonly HashSet<string> _said = [];

    internal CrossingNotices(ConsoleHandler console) => _console = console;

    internal void Lost(string type, string site)
    {
        var article = type.Length > 0 && "AEIO".Contains(type[0]) ? "an" : "a";
        Say(site, $"xript: {article} {type} {site} crossed as a plain object (only plain objects, arrays and primitives cross)");
    }

    internal void UndeliveredFunction(string site) =>
        Say(site, $"xript: a function {site} could not be delivered and arrived as undefined");

    private void Say(string site, string message)
    {
        lock (_said)
        {
            if (!_said.Add(site)) return;
        }
        try
        {
            _console.Dispatch(LogSeverity.Warn, message);
        }
        catch
        {
        }
    }
}
