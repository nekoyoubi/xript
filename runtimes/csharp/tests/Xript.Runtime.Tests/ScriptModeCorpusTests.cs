using System.Text.Json.Nodes;
using Xript.Runtime;

namespace Xript.Runtime.Tests;

/// <summary>
/// Holds the language mode code runs in to <c>spec/script-mode-tests.json</c>: a classic mod entry
/// and host <c>Execute</c> code run as sloppy-mode scripts in every runtime.
/// </summary>
public class ScriptModeCorpusTests
{
    private const string ProbeMod = """{ "xript": "0.10", "name": "mode-probe", "version": "1.0.0", "entry": "main.js" }""";

    public static TheoryData<int, string> Corpus()
    {
        var corpus = Load();
        var data = new TheoryData<int, string>();
        var cases = corpus["cases"]!.AsArray();
        for (var i = 0; i < cases.Count; i++)
            foreach (var path in corpus["paths"]!.AsArray())
                data.Add(i, path!.GetValue<string>());
        return data;
    }

    [Theory]
    [MemberData(nameof(Corpus))]
    public void Matches_Shared_Script_Mode_Corpus(int index, string path)
    {
        var corpus = Load();
        var testCase = corpus["cases"]!.AsArray()[index]!.AsObject();
        var script = testCase["script"]!.GetValue<string>();
        using var rt = XriptRuntime.Create(corpus["manifest"]!.ToJsonString(), new RuntimeOptions { HostBindings = new HostBindings() });
        if (path == "execute")
            rt.Execute(script);
        else
            rt.LoadMod(ProbeMod, new Dictionary<string, string> { ["main.js"] = script });
        var seen = JsonNode.Parse(rt.Execute("seen").Value.GetRawText());
        Assert.True(JsonNode.DeepEquals(testCase["expected"], seen), $"{testCase["name"]} ({path}): {seen?.ToJsonString()}");
    }

    private static JsonObject Load()
    {
        var dir = AppContext.BaseDirectory;
        while (dir is not null)
        {
            var candidate = Path.Combine(dir, "spec", "script-mode-tests.json");
            if (File.Exists(candidate))
                return JsonNode.Parse(File.ReadAllText(candidate))!.AsObject();
            dir = Path.GetDirectoryName(dir.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar));
        }
        throw new FileNotFoundException("could not locate spec/script-mode-tests.json from the test output directory");
    }
}
