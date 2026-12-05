using System.Text.Json;
using Xript.Runtime;

namespace Xript.Runtime.Tests;

/// <summary>
/// The shared caller continuation corpus: a promise continuation is credited to the mod whose
/// code queued it, here exactly as in the other three runtimes. C# settles every call before it
/// returns, so the cases that need a genuinely pending async binding do not apply.
/// </summary>
public class CallerContinuationCorpusTests
{
    private static JsonElement Corpus
    {
        get
        {
            var path = Path.Combine(
                AppContext.BaseDirectory, "..", "..", "..", "..", "..", "..", "..", "spec", "caller-continuation-tests.json");
            return JsonDocument.Parse(File.ReadAllText(Path.GetFullPath(path))).RootElement.Clone();
        }
    }

    public static TheoryData<string> CaseNames()
    {
        var data = new TheoryData<string>();
        foreach (var entry in Corpus.GetProperty("cases").EnumerateArray())
        {
            if (entry.TryGetProperty("requires", out var requires) && requires.GetString() == "pending")
                continue;
            data.Add(entry.GetProperty("name").GetString()!);
        }
        return data;
    }

    [Theory]
    [MemberData(nameof(CaseNames))]
    public void Applies_The_Corpus_Case(string name)
    {
        var corpus = Corpus;
        var testCase = corpus.GetProperty("cases").EnumerateArray()
            .First(c => c.GetProperty("name").GetString() == name);

        var log = new List<string>();
        var bindings = new HostBindings();
        bindings.AddFunction("who", (CallerHostFunction)((info, args) =>
        {
            log.Add($"{args[0].GetString()}={info.ModId ?? "null"}");
            return JsonSerializer.SerializeToElement<object?>(null);
        }));

        var capabilities = testCase.TryGetProperty("capabilities", out var granted)
            ? granted.EnumerateArray().Select(c => c.GetString()!).ToList()
            : [];
        using var runtime = XriptRuntime.Create(
            corpus.GetProperty("base").GetRawText(),
            new RuntimeOptions { HostBindings = bindings, Capabilities = capabilities });
        foreach (var mod in testCase.GetProperty("mods").EnumerateArray())
        {
            var modName = mod.GetProperty("name").GetString()!;
            var modManifest = JsonSerializer.Serialize(new { xript = "0.10", name = modName, version = "1.0.0", entry = "main.js" });
            runtime.LoadMod(modManifest, new Dictionary<string, string> { ["main.js"] = mod.GetProperty("source").GetString()! });
        }

        var index = 0;
        foreach (var step in testCase.GetProperty("steps").EnumerateArray())
        {
            var label = $"step {index++}: {step.GetRawText()}";
            if (step.TryGetProperty("invoke", out var invoke))
            {
                runtime.InvokeModExport(invoke.GetString()!, step.GetProperty("export").GetString()!, []);
            }
            else if (step.TryGetProperty("emit", out var emit))
            {
                runtime.Emit(emit.GetString()!);
            }
            else if (step.TryGetProperty("fire", out var fire))
            {
                runtime.FireHook(fire.GetString()!);
            }
            else if (step.TryGetProperty("expect", out var expect))
            {
                var expected = expect.EnumerateArray().Select(e => e.GetString()!).ToList();
                var actual = log.ToList();
                if (step.TryGetProperty("unordered", out var unordered) && unordered.GetBoolean())
                {
                    expected.Sort(StringComparer.Ordinal);
                    actual.Sort(StringComparer.Ordinal);
                }
                Assert.True(expected.SequenceEqual(actual), $"{label}\n   actual: [{string.Join(", ", actual)}]");
                log.Clear();
            }
            else
            {
                Assert.Fail($"unknown step kind: {label}");
            }
        }
    }

    private static (XriptRuntime Runtime, List<string> Log) Recording()
    {
        var log = new List<string>();
        var bindings = new HostBindings();
        bindings.AddFunction("who", (CallerHostFunction)((info, args) =>
        {
            log.Add($"{args[0].GetString()}={info.ModId ?? "null"}");
            return JsonSerializer.SerializeToElement<object?>(null);
        }));
        return (XriptRuntime.Create(Corpus.GetProperty("base").GetRawText(), new RuntimeOptions { HostBindings = bindings }), log);
    }

    private static string EntryMod(string name, string format = "script") =>
        JsonSerializer.Serialize(new { xript = "0.10", name, version = "1.0.0", entry = new { script = "main.js", format } });

    [Theory]
    [InlineData("script")]
    [InlineData("module")]
    public void A_fire_a_mod_entry_starts_never_credits_another_handlers_continuations_to_it(string format)
    {
        var (runtime, log) = Recording();
        using var _ = runtime;
        runtime.LoadMod(EntryMod("beta"), new() { ["main.js"] = "events.on('relay', async function () { who('b1'); await null; who('b2'); });" });
        runtime.LoadMod(EntryMod("alpha", format), new() { ["main.js"] = "Promise.resolve().then(function () { who('own'); }); events.emit('relay'); who('emitted'); // trailing comment" });

        Assert.Equal(["b1=beta", "emitted=alpha", "own=alpha", "b2=null"], log);
    }

    [Theory]
    [InlineData("script")]
    [InlineData("module")]
    public void An_entry_with_no_foreign_handler_keeps_its_continuations(string format)
    {
        var (runtime, log) = Recording();
        using var _ = runtime;
        runtime.LoadMod(EntryMod("alpha", format), new() { ["main.js"] = "(async function () { await null; who('later'); })(); who('now');" });

        Assert.Equal(["now=alpha", "later=alpha"], log);
    }

    [Fact]
    public void An_entrys_errors_keep_their_own_messages()
    {
        var (runtime, _) = Recording();
        using var rt = runtime;
        var thrown = Assert.Throws<ModEntryException>(() =>
            rt.LoadMod(EntryMod("alpha"), new() { ["main.js"] = "var a = 1;\nvar b = 2;\nthrow new Error('line three');" }));
        Assert.Contains("line three", thrown.Message);

        var syntax = Assert.Throws<ModEntryException>(() =>
            rt.LoadMod(EntryMod("beta"), new() { ["main.js"] = "var a = 1;\nvar b = (;" }));
        Assert.Contains("Unexpected token ';' (<anonymous>:2:10)", syntax.Message);

        Assert.Equal(7, rt.Execute("var probe = 7; probe").Value.GetInt32());
    }

    [Fact]
    public void A_fire_a_hook_handler_starts_never_credits_another_handlers_continuations_to_it()
    {
        var log = new List<string>();
        var bindings = new HostBindings();
        bindings.AddFunction("who", (CallerHostFunction)((info, args) =>
        {
            log.Add($"{args[0].GetString()}={info.ModId ?? "null"}");
            return JsonSerializer.SerializeToElement<object?>(null);
        }));
        using var runtime = XriptRuntime.Create(Corpus.GetProperty("base").GetRawText(), new RuntimeOptions { HostBindings = bindings });
        string Mod(string name) => JsonSerializer.Serialize(new { xript = "0.10", name, version = "1.0.0", entry = "main.js" });

        runtime.LoadMod(Mod("beta"), new() { ["main.js"] = "events.on('relay', async function () { who('b1'); await null; who('b2'); });" });
        runtime.LoadMod(Mod("alpha"), new() { ["main.js"] = "hooks.tock(function () { events.emit('relay'); who('emitted'); });" });
        runtime.FireHook("tock");

        Assert.Equal(["b1=beta", "emitted=alpha", "b2=null"], log);
    }
}
