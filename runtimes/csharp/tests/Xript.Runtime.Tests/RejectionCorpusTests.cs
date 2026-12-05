using System.Text.Json;
using System.Text.Json.Nodes;
using Xript.Runtime;

namespace Xript.Runtime.Tests;

/// <summary>
/// The shared unhandled rejection corpus (<c>spec/rejection-tests.json</c>). Jint's tracker
/// reports a rejection as it happens, so C# knows the mod that was running and compares it.
/// C# has no async entry point, so <c>executeAsync</c> steps do not apply, as they do not in
/// <c>spec/async-tests.json</c>.
/// </summary>
public class RejectionCorpusTests
{
    private static readonly JsonObject Corpus = HookErrorCorpusTests.Load("rejection-tests.json");

    public static TheoryData<string, string> Cases()
    {
        var data = new TheoryData<string, string>();
        foreach (var testCase in Corpus["cases"]!.AsArray())
            foreach (var sink in new[] { "none", "record", "throw" })
                data.Add(testCase!["name"]!.GetValue<string>(), sink);
        return data;
    }

    private static JsonObject Spell(UnhandledRejection rejection) => new()
    {
        ["mod"] = rejection.Mod,
        ["name"] = rejection.Name,
        ["message"] = rejection.Message,
        ["stack"] = rejection.Stack,
    };

    [Theory]
    [MemberData(nameof(Cases))]
    public void Applies_The_Corpus_Case(string name, string sink)
    {
        var testCase = Corpus["cases"]!.AsArray().First(c => c!["name"]!.GetValue<string>() == name)!;
        var heard = new List<JsonObject>();
        var bindings = new HostBindings();
        bindings.AddFunction("fail", args => throw new InvalidOperationException(args[0].GetString()));
        var options = new RuntimeOptions { HostBindings = bindings };
        if (sink == "record") options.OnUnhandledRejection = rejection => heard.Add(Spell(rejection));
        if (sink == "throw") options.OnUnhandledRejection = _ => throw new InvalidOperationException("sink");

        using var runtime = XriptRuntime.Create(Corpus["manifest"]!.ToJsonString(), options);
        if (testCase["mods"] is JsonArray mods)
            foreach (var mod in mods)
                runtime.LoadMod(HookErrorCorpusTests.ModManifest(mod!), new Dictionary<string, string> { ["main.js"] = mod!["source"]!.GetValue<string>() });

        var index = 0;
        foreach (var node in testCase["steps"]!.AsArray())
        {
            var step = node!.AsObject();
            var label = $"step {index++} ({sink})";
            if (step.ContainsKey("executeAsync"))
                continue;
            heard.Clear();
            if (step["load"] is JsonObject load)
            {
                var modName = load["name"]!.GetValue<string>();
                object entry = load["module"]?.GetValue<bool>() == true ? new { script = "main.js", format = "module" } : "main.js";
                runtime.LoadMod(
                    JsonSerializer.Serialize(new { xript = "0.10", name = modName, version = "1.0.0", entry }),
                    new Dictionary<string, string> { ["main.js"] = load["source"]!.GetValue<string>() });
                if (sink == "record")
                    HookErrorCorpusTests.AssertReports(step["rejections"]!.AsArray(), heard, label);
                continue;
            }
            JsonElement actual;
            if (step["execute"] is { } execute)
                actual = runtime.Execute(execute.GetValue<string>()).Value;
            else if (step["invoke"] is { } invoke)
                actual = runtime.InvokeModExport(step["as"]!.GetValue<string>(), invoke.GetValue<string>(),
                    [.. step["args"]!.AsArray().Select(HookErrorCorpusTests.Element)]);
            else
                throw new InvalidOperationException($"unknown step kind: {label}");

            Assert.True(JsonNode.DeepEquals(step["expect"], JsonSerializer.SerializeToNode(actual)),
                $"{label}: expected {step["expect"]?.ToJsonString()}, got {actual.GetRawText()}");
            if (sink == "record")
                HookErrorCorpusTests.AssertReports(step["rejections"]!.AsArray(), heard, label);
        }
    }
}
