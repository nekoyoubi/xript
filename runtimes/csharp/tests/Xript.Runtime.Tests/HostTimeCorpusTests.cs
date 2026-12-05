using System.Text.Json;
using Xript.Runtime;

namespace Xript.Runtime.Tests;

/// <summary>
/// The shared host time corpus: with <see cref="RuntimeOptions.CountHostTime"/> off, time inside a
/// host binding leaves the budget alone, here exactly as in the other runtimes. C# has no
/// genuinely pending async binding, so the parked cases (<c>requires: "pending"</c>) do not apply.
/// The <c>requires: "settle"</c> cases run: C# calls a retained callback synchronously and settles
/// its result inside the call, so <c>settle</c> retains the callback and invokes it in place.
/// </summary>
public class HostTimeCorpusTests
{
    private static JsonElement Corpus
    {
        get
        {
            var path = Path.Combine(
                AppContext.BaseDirectory, "..", "..", "..", "..", "..", "..", "..", "spec", "host-time-tests.json");
            return JsonDocument.Parse(File.ReadAllText(Path.GetFullPath(path))).RootElement.Clone();
        }
    }

    public static TheoryData<string> CaseNames() => Cases(pending: false);

    public static TheoryData<string> PendingCaseNames() => Cases(pending: true);

    private static TheoryData<string> Cases(bool pending)
    {
        var data = new TheoryData<string>();
        foreach (var entry in Corpus.GetProperty("cases").EnumerateArray())
        {
            var isPending = entry.TryGetProperty("requires", out var requires) && requires.GetString() == "pending";
            if (isPending == pending)
                data.Add(entry.GetProperty("name").GetString()!);
        }
        return data;
    }

    [Theory(Skip = "requires: \"pending\" — only a runtime whose async binding hands script a genuinely pending promise runs these, and C# settles before the call returns")]
    [MemberData(nameof(PendingCaseNames))]
    public void Skips_A_Pending_Case(string name)
    {
        _ = name;
    }

    [Theory]
    [MemberData(nameof(CaseNames))]
    public void Applies_The_Corpus_Case(string name)
    {
        var corpus = Corpus;
        var testCase = corpus.GetProperty("cases").EnumerateArray()
            .First(c => c.GetProperty("name").GetString() == name);

        var bindings = new HostBindings();
        bindings.AddFunction("work", args =>
        {
            Thread.Sleep(args[0].GetInt32());
            return JsonSerializer.SerializeToElement<object?>(null);
        });
        bindings.AddFunction("call", args =>
        {
            var callback = XriptCallback.From(args[0]) ?? throw new InvalidOperationException("no callback");
            return callback.Invoke();
        });
        bindings.AddFunction("settle", args =>
        {
            var retained = (XriptCallback.From(args[0]) ?? throw new InvalidOperationException("no callback")).Retain();
            try
            {
                return retained.Invoke();
            }
            finally
            {
                retained.Release();
            }
        });

        using var runtime = XriptRuntime.Create(corpus.GetProperty("base").GetRawText(), new RuntimeOptions
        {
            HostBindings = bindings,
            CountHostTime = testCase.GetProperty("countHostTime").GetBoolean(),
        });

        object actual;
        try
        {
            actual = runtime.Execute(testCase.GetProperty("script").GetString()!).Value.GetRawText();
        }
        catch (ExecutionLimitException ex) when (ex.Limit == "timeout_ms")
        {
            actual = "limit";
        }

        var expect = testCase.GetProperty("expect");
        var expected = expect.ValueKind == JsonValueKind.String ? (object)"limit" : expect.GetProperty("value").GetRawText();
        Assert.Equal(expected, actual);
    }
}
