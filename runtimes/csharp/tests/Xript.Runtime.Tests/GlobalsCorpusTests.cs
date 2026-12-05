using System.Text.Json;
using System.Text.Json.Nodes;
using Xript.Runtime;

namespace Xript.Runtime.Tests;

/// <summary>
/// The shared globals corpus: the globals a sandbox promises are present, host-flavored ones
/// are absent, every other global is a decided engine-dependent one, and <c>eval</c>,
/// <c>Function</c>, and <c>queueMicrotask</c> behave as the corpus pins them.
/// </summary>
public class GlobalsCorpusTests
{
    private static JsonElement Corpus
    {
        get
        {
            var path = Path.Combine(
                AppContext.BaseDirectory, "..", "..", "..", "..", "..", "..", "..", "spec", "globals-tests.json");
            return JsonDocument.Parse(File.ReadAllText(Path.GetFullPath(path))).RootElement.Clone();
        }
    }

    private static List<string> Names(JsonElement list) => list.EnumerateArray().Select(n => n.GetString()!).ToList();

    private static XriptRuntime Runtime()
    {
        var bindings = new HostBindings();
        bindings.AddNamespace("probe", new Dictionary<string, HostFunction>
        {
            ["ping"] = _ => JsonSerializer.SerializeToElement("pong"),
        });
        return XriptRuntime.Create(Corpus.GetProperty("manifest").GetRawText(), new RuntimeOptions { HostBindings = bindings });
    }

    private static string Canonical(JsonElement value) => JsonNode.Parse(value.GetRawText())?.ToJsonString() ?? "null";

    public static TheoryData<string> CaseNames(string section)
    {
        var data = new TheoryData<string>();
        foreach (var entry in Corpus.GetProperty(section).EnumerateArray())
            data.Add(entry.GetProperty("name").GetString()!);
        return data;
    }

    [Fact]
    public void Globals_Match_The_Contract()
    {
        var corpus = Corpus;
        using var rt = Runtime();
        var own = Names(rt.Execute("Object.getOwnPropertyNames(globalThis)").Value);
        foreach (var name in Names(corpus.GetProperty("present")))
            Assert.True(own.Contains(name), $"missing {name}");
        foreach (var name in Names(corpus.GetProperty("absent")))
        {
            Assert.False(own.Contains(name), $"unexpected {name}");
            Assert.Equal("undefined", rt.Execute($"typeof {name}").Value.GetString());
        }
        var decided = Names(corpus.GetProperty("present")).Concat(Names(corpus.GetProperty("engineDependent"))).ToHashSet();
        Assert.Empty(own.Where(name => !decided.Contains(name)));
    }

    [Theory]
    [MemberData(nameof(CaseNames), "cases")]
    public void Case_Holds(string name)
    {
        var testCase = Corpus.GetProperty("cases").EnumerateArray().First(c => c.GetProperty("name").GetString() == name);
        using var rt = Runtime();
        var result = rt.Execute(testCase.GetProperty("script").GetString()!);
        Assert.Equal(Canonical(testCase.GetProperty("expected")), Canonical(result.Value));
    }

    [Theory]
    [MemberData(nameof(CaseNames), "asyncCases")]
    public void Async_Case_Holds(string name)
    {
        var testCase = Corpus.GetProperty("asyncCases").EnumerateArray().First(c => c.GetProperty("name").GetString() == name);
        using var rt = Runtime();
        var result = rt.Execute("(async function () {" + testCase.GetProperty("body").GetString() + "\n})()");
        Assert.Equal(Canonical(testCase.GetProperty("expected")), Canonical(result.Value));
    }
}
