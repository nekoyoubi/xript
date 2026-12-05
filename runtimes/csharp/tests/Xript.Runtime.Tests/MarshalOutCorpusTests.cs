using System.Text.Json;
using System.Text.Json.Nodes;
using Xript.Runtime;

namespace Xript.Runtime.Tests;

/// <summary>
/// Holds sandbox-to-host marshalling to the shared corpus in <c>spec/marshal-out-tests.json</c>:
/// a script value crossing out is data, and a script function never reaches the host as something
/// callable. A function marshals to null at the top level and as an array element and is omitted
/// as an object property, matching what JSON serialization produces.
/// </summary>
public class MarshalOutCorpusTests
{
    private const string Manifest = """
        { "xript": "0.1", "name": "marshal-out-probe" }
        """;

    public static TheoryData<int, string> Corpus()
    {
        var cases = Cases();
        var data = new TheoryData<int, string>();
        for (var i = 0; i < cases.Count; i++)
            data.Add(i, cases[i]!["name"]!.GetValue<string>());
        return data;
    }

    [Theory]
    [MemberData(nameof(Corpus))]
    public void Matches_Shared_Marshal_Out_Corpus(int index, string name)
    {
        var testCase = Cases()[index]!.AsObject();
        using var rt = XriptRuntime.Create(Manifest, new RuntimeOptions { HostBindings = new HostBindings() });
        var result = rt.Execute(testCase["script"]!.GetValue<string>());

        // A JSON null in the corpus is a null JsonNode reference, so serialize defensively.
        var expectedJson = testCase.TryGetPropertyValue("expected", out var e) && e is not null ? e.ToJsonString() : "null";
        var expected = JsonNode.Parse(expectedJson);
        var actual = JsonNode.Parse(result.Value.GetRawText());

        Assert.True(JsonNode.DeepEquals(expected, actual),
            $"{name}\nexpected: {expectedJson}\nactual:   {result.Value.GetRawText()}");
    }

    private static JsonArray Cases() =>
        JsonNode.Parse(File.ReadAllText(CorpusPath()))!["cases"]!.AsArray();

    private static JsonObject Notices() =>
        JsonNode.Parse(File.ReadAllText(CorpusPath()))!["notices"]!.AsObject();

    public static TheoryData<int, string> NoticeCorpus()
    {
        var cases = Notices()["cases"]!.AsArray();
        var data = new TheoryData<int, string>();
        for (var i = 0; i < cases.Count; i++)
            data.Add(i, cases[i]!["name"]!.GetValue<string>());
        return data;
    }

    private static JsonElement Null() => JsonDocument.Parse("null").RootElement.Clone();

    /// <summary>
    /// The corpus bindings: <c>keep</c> holds on to the callback marker it receives and
    /// <c>giveBack</c> hands it back, after the call that received it has ended.
    /// </summary>
    private static HostBindings NoticeBindings()
    {
        JsonElement held = Null();
        var bindings = new HostBindings();
        bindings.AddFunction("sink", _ => Null());
        bindings.AddFunction("call", args =>
        {
            XriptCallback.From(args[0])!.Invoke();
            return Null();
        });
        bindings.AddFunction("keep", args =>
        {
            held = args[0].Clone();
            return Null();
        });
        bindings.AddFunction("giveBack", _ => held);
        bindings.AddFunction("echo", args => args.Length > 0 ? args[0] : Null());
        bindings.AddFunction("lookalike", _ => JsonDocument.Parse("""{ "$xriptCallback": "1:0:1:lookalike" }""").RootElement.Clone());
        return bindings;
    }

    [Theory]
    [MemberData(nameof(NoticeCorpus))]
    public void Matches_Shared_Crossing_Notice_Corpus(int index, string name)
    {
        var notices = Notices();
        var testCase = notices["cases"]!.AsArray()[index]!.AsObject();
        var warned = new List<string>();
        using var rt = XriptRuntime.Create(notices["manifest"]!.ToJsonString(), new RuntimeOptions
        {
            HostBindings = NoticeBindings(),
            Console = new ConsoleHandler { Warn = warned.Add },
        });
        if (testCase["exportReturns"] is { } returns)
        {
            var mod = notices["mod"]!;
            var source = $"xript.exports.register('make', function () {{ return {returns.GetValue<string>()}; }});";
            rt.LoadMod(mod.ToJsonString(), new Dictionary<string, string> { [mod["entry"]!["script"]!.GetValue<string>()] = source });
        }

        JsonElement? last = null;
        foreach (var step in testCase["steps"]!.AsArray())
        {
            var (kind, arg) = step!.AsObject().First();
            var text = arg!.GetValue<string>();
            switch (kind)
            {
                case "execute": last = rt.Execute(text).Value; break;
                case "export": rt.InvokeExport(text, []); break;
                case "hook": rt.FireHook(text); break;
                case "emit": rt.Emit(text); break;
                default: throw new InvalidOperationException($"unknown step {kind}");
            }
        }

        var expected = testCase["notices"]!.AsArray().Select(line => line!.GetValue<string>()).ToList();
        Assert.True(expected.SequenceEqual(warned), $"{name}\nexpected: {string.Join(" | ", expected)}\nwarned:   {string.Join(" | ", warned)}");
        if (testCase["result"] is { } result)
            Assert.True(JsonNode.DeepEquals(result, JsonNode.Parse(last!.Value.GetRawText())), $"{name}: result {last!.Value.GetRawText()}");
    }

    private static JsonObject Crossings() =>
        JsonNode.Parse(File.ReadAllText(CorpusPath()))!["crossings"]!.AsObject();

    private static readonly string[] CrossingPaths = ["execute", "export", "hook", "event", "argument"];

    public static TheoryData<int, string> CrossingCorpus()
    {
        var cases = Crossings()["cases"]!.AsArray();
        var data = new TheoryData<int, string>();
        for (var i = 0; i < cases.Count; i++)
        {
            var paths = cases[i]!["paths"]?.AsArray().Select(path => path!.GetValue<string>()) ?? CrossingPaths;
            foreach (var path in paths)
                data.Add(i, path);
        }
        return data;
    }

    private static JsonElement ReadThroughPath(JsonObject crossings, string path, string value)
    {
        var received = new List<JsonElement>();
        var bindings = new HostBindings();
        bindings.AddFunction("sink", args =>
        {
            received.Add(args.Length > 0 ? args[0].Clone() : Null());
            return Null();
        });
        using var rt = XriptRuntime.Create(crossings["manifest"]!.ToJsonString(), new RuntimeOptions { HostBindings = bindings });
        switch (path)
        {
            case "execute":
                return rt.Execute($"({value})").Value;
            case "export":
                var mod = crossings["mod"]!;
                var source = $"xript.exports.register('make', function () {{ return ({value}); }});";
                rt.LoadMod(mod.ToJsonString(), new Dictionary<string, string> { [mod["entry"]!["script"]!.GetValue<string>()] = source });
                return rt.InvokeExport("make", []);
            case "hook":
                rt.Execute($"hooks.probe(function () {{ return ({value}); }})");
                return rt.FireHook("probe")[0];
            case "event":
                rt.Execute($"events.on('probed', function () {{ return ({value}); }})");
                return rt.Emit("probed")[0];
            default:
                rt.Execute($"sink({value})");
                return received[0];
        }
    }

    [Theory]
    [MemberData(nameof(CrossingCorpus))]
    public void Matches_Shared_Outbound_Crossing_Corpus(int index, string path)
    {
        var crossings = Crossings();
        var testCase = crossings["cases"]!.AsArray()[index]!.AsObject();
        var name = $"{testCase["name"]!.GetValue<string>()} ({path})";
        var value = testCase["value"]!.GetValue<string>();
        if (testCase["limit"]?.GetValue<bool>() == true)
        {
            Assert.Throws<ExecutionLimitException>(() => ReadThroughPath(crossings, path, value));
            return;
        }
        var actual = ReadThroughPath(crossings, path, value);
        var read = JsonNode.Parse(actual.GetRawText());
        if (testCase["stack"]?.GetValue<bool>() == true)
        {
            var fields = read!.AsObject();
            Assert.True(fields.TryGetPropertyValue("stack", out var stack) && stack?.GetValueKind() == JsonValueKind.String, $"{name}: stack in {actual.GetRawText()}");
            fields.Remove("stack");
        }
        Assert.True(JsonNode.DeepEquals(testCase["expected"], read), $"{name}: {actual.GetRawText()}");
    }

    private static string CorpusPath()
    {
        var dir = AppContext.BaseDirectory;
        while (dir is not null)
        {
            var candidate = Path.Combine(dir, "spec", "marshal-out-tests.json");
            if (File.Exists(candidate))
                return candidate;
            dir = Path.GetDirectoryName(dir.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar));
        }
        throw new FileNotFoundException("could not locate spec/marshal-out-tests.json from the test output directory");
    }
}
