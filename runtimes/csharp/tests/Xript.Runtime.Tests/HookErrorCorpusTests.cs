using System.Text.Json;
using System.Text.Json.Nodes;
using Xript.Runtime;

namespace Xript.Runtime.Tests;

/// <summary>
/// The shared handler-failure corpus (<c>spec/hook-error-tests.json</c>). C# settles promise
/// results on its synchronous entry points, so a <c>promise: true</c> step compares
/// <c>settled</c> and <c>settledErrors</c>.
/// </summary>
public class HookErrorCorpusTests
{
    internal static JsonObject Load(string file)
    {
        var path = Path.Combine(
            AppContext.BaseDirectory, "..", "..", "..", "..", "..", "..", "..", "spec", file);
        return JsonNode.Parse(File.ReadAllText(Path.GetFullPath(path)))!.AsObject();
    }

    private static readonly JsonObject Corpus = Load("hook-error-tests.json");

    public static TheoryData<string, string> Cases()
    {
        var data = new TheoryData<string, string>();
        foreach (var testCase in Corpus["cases"]!.AsArray())
            foreach (var sink in new[] { "none", "record", "throw" })
                data.Add(testCase!["name"]!.GetValue<string>(), sink);
        return data;
    }

    internal static string ModManifest(JsonNode mod)
    {
        var manifest = new JsonObject
        {
            ["xript"] = "0.10",
            ["name"] = mod["name"]!.GetValue<string>(),
            ["version"] = "1.0.0",
        };
        if (mod["exports"] is JsonArray exports)
        {
            var declared = new JsonObject();
            foreach (var name in exports)
                declared[name!.GetValue<string>()] = new JsonObject { ["description"] = name.GetValue<string>() };
            manifest["entry"] = new JsonObject { ["script"] = "main.js", ["exports"] = declared };
        }
        else
        {
            manifest["entry"] = "main.js";
        }
        if (mod["fills"] is { } fills)
            manifest["fills"] = fills.DeepClone();
        return manifest.ToJsonString();
    }

    internal static JsonElement Element(JsonNode? node) =>
        JsonSerializer.SerializeToElement(node);

    internal static void AssertReports(JsonArray expected, IReadOnlyList<JsonObject> actual, string label)
    {
        Assert.True(expected.Count == actual.Count,
            $"{label}: expected {expected.Count} reports, got {JsonSerializer.Serialize(actual)}");
        for (var i = 0; i < expected.Count; i++)
        {
            var want = expected[i]!.AsObject();
            var got = actual[i];
            var stack = got["stack"];
            Assert.True(stack is null || stack.GetValueKind() == JsonValueKind.String, $"{label}: stack is a string or null");
            foreach (var key in new[] { "kind", "id", "phase", "mod", "name", "message", "stack" })
            {
                if (!want.ContainsKey(key)) continue;
                Assert.True(JsonNode.DeepEquals(want[key], got[key]),
                    $"{label}: report {i} {key}: expected {want[key]?.ToJsonString() ?? "null"}, got {got[key]?.ToJsonString() ?? "null"}");
            }
            if (want["messageContains"] is { } contains)
                Assert.True(got["message"]!.GetValue<string>().Contains(contains.GetValue<string>()),
                    $"{label}: report {i} message \"{got["message"]}\"");
        }
    }

    private static JsonObject Spell(HookError error) => new()
    {
        ["kind"] = error.Kind.ToString().ToLowerInvariant(),
        ["id"] = error.Id,
        ["phase"] = error.Phase,
        ["mod"] = error.Mod,
        ["name"] = error.Name,
        ["message"] = error.Message,
        ["stack"] = error.Stack,
    };

    [Theory]
    [MemberData(nameof(Cases))]
    public void Applies_The_Corpus_Case(string name, string sink)
    {
        var testCase = Corpus["cases"]!.AsArray().First(c => c!["name"]!.GetValue<string>() == name)!;
        var heard = new List<JsonObject>();
        var bindings = new HostBindings();
        bindings.AddFunction("secret", _ => JsonSerializer.SerializeToElement("s3cret"));
        var options = new RuntimeOptions { HostBindings = bindings };
        if (sink == "record") options.OnHookError = error => heard.Add(Spell(error));
        if (sink == "throw") options.OnHookError = _ => throw new InvalidOperationException("sink");

        using var runtime = XriptRuntime.Create(Corpus["manifest"]!.ToJsonString(), options);
        if (testCase["host"] is { } host)
            runtime.Execute(host.GetValue<string>());
        if (testCase["mods"] is JsonArray mods)
            foreach (var mod in mods)
                runtime.LoadMod(ModManifest(mod!), new Dictionary<string, string> { ["main.js"] = mod!["source"]!.GetValue<string>() });

        var index = 0;
        foreach (var node in testCase["steps"]!.AsArray())
        {
            var step = node!.AsObject();
            var label = $"step {index++} ({sink})";
            heard.Clear();
            var fireOptions = new FireHookOptions
            {
                Phase = step["phase"]?.GetValue<string>(),
                Data = step.ContainsKey("data") ? Element(step["data"]) : null,
            };
            JsonElement[]? actual = null;
            if (step["fire"] is { } fire)
                actual = runtime.FireHook(fire.GetValue<string>(), fireOptions);
            else if (step["fireAsync"] is { } fireAsync)
                actual = runtime.FireHookAsync(fireAsync.GetValue<string>(), fireOptions).GetAwaiter().GetResult();
            else if (step["emit"] is { } emit)
                actual = runtime.Emit(emit.GetValue<string>(), step.ContainsKey("payload") ? new FireHookOptions { Data = Element(step["payload"]) } : null);
            else if (step["emitAsync"] is { } emitAsync)
                actual = runtime.EmitAsync(emitAsync.GetValue<string>(), step.ContainsKey("payload") ? new FireHookOptions { Data = Element(step["payload"]) } : null).GetAwaiter().GetResult();
            else if (step["fragment"] is { } fragment)
                runtime.FireFragmentHook(fragment.GetValue<string>(), step["lifecycle"]!.GetValue<string>());
            else
                Assert.Fail($"unknown step kind: {label}");

            var settles = step["promise"]?.GetValue<bool>() == true;
            var expect = settles ? step["settled"] : step["expect"];
            var errors = settles ? step["settledErrors"] : step["errors"];
            if (expect is not null)
                Assert.True(JsonNode.DeepEquals(expect, JsonSerializer.SerializeToNode(actual)),
                    $"{label}: expected {expect.ToJsonString()}, got {JsonSerializer.Serialize(actual)}");
            if (sink == "record")
                AssertReports(errors!.AsArray(), heard, label);
        }
    }
}
