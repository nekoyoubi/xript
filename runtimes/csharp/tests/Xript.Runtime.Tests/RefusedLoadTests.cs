using System.Text.Json;

namespace Xript.Runtime.Tests;

/// <summary>A mod whose load is refused leaves nothing live behind it.</summary>
public class RefusedLoadTests
{
    private const string Host = """
        { "xript": "0.10", "name": "refusal-probe",
          "bindings": { "keep": { "description": "Keeps a callback.", "params": [{ "name": "fn", "type": "function", "retain": true }] } },
          "hooks": { "tick": { "description": "A tick." } },
          "events": [{ "id": "ping", "description": "A ping." }],
          "slots": [{ "id": "step", "accepts": ["application/x-xript-hook"], "description": "A hook slot." }] }
        """;

    private static string Mod(string handler) => $$"""
        { "xript": "0.10", "name": "alpha", "version": "1.0.0",
          "entry": { "script": "main.js", "exports": { "present": { "description": "Present." } } },
          "fills": { "step": [{ "handler": "{{handler}}" }] } }
        """;

    private const string Entry = """
        hooks.tick(function () { return 'tick'; });
        hooks.fragment.mount('panel', function (data, ui) { ui.setText('#a', 'x'); });
        events.on('ping', function () { return 'pong'; });
        keep(function () { return 'kept'; });
        xript.exports.register('present', function () { return 'here'; });
        """;

    private sealed class Probe
    {
        public List<RetainedCallback> Kept { get; } = [];

        public XriptRuntime Runtime(ExportRefPolicy? exportRefs = null)
        {
            var bindings = new HostBindings();
            bindings.AddFunction("keep", args =>
            {
                Kept.Add(XriptCallback.From(args[0])!.Retain());
                return JsonSerializer.SerializeToElement<object?>(null);
            });
            return XriptRuntime.Create(Host, new RuntimeOptions { HostBindings = bindings, ExportRefs = exportRefs });
        }
    }

    private static void AssertNothingLive(XriptRuntime rt, Probe probe)
    {
        Assert.Empty(rt.FireHook("tick"));
        Assert.Empty(rt.Emit("ping"));
        Assert.Empty(rt.FireFragmentHook("panel", "mount"));
        Assert.Throws<InvokeException>(() => rt.InvokeExport("present", []));
        var callback = Assert.Single(probe.Kept);
        Assert.Equal("released", Assert.Throws<CallbackException>(() => callback.Invoke()).Reason);
    }

    [Fact]
    public void A_mod_refused_for_a_missing_export_leaves_nothing_live()
    {
        var probe = new Probe();
        using var rt = probe.Runtime(ExportRefPolicy.Throw);
        Assert.Throws<ModEntryException>(() => rt.LoadMod(Mod("absent"), new() { ["main.js"] = Entry }));
        AssertNothingLive(rt, probe);
    }

    [Fact]
    public void A_mod_whose_entry_throws_leaves_nothing_live()
    {
        var probe = new Probe();
        using var rt = probe.Runtime();
        Assert.Throws<ModEntryException>(() => rt.LoadMod(Mod("present"), new() { ["main.js"] = Entry + "throw new Error('late');" }));
        AssertNothingLive(rt, probe);
    }

    [Fact]
    public void Reloading_a_refused_mod_does_not_duplicate_its_handlers()
    {
        var probe = new Probe();
        using var rt = probe.Runtime(ExportRefPolicy.Throw);
        Assert.Throws<ModEntryException>(() => rt.LoadMod(Mod("absent"), new() { ["main.js"] = Entry }));
        rt.LoadMod(Mod("present"), new() { ["main.js"] = Entry });

        Assert.Equal(["tick"], rt.FireHook("tick").Select(value => value.GetString()));
        Assert.Equal(["here"], rt.FireHook("step").Select(value => value.GetString()));
        Assert.Single(rt.Emit("ping"));
        Assert.Equal("here", rt.InvokeExport("present", []).GetString());
    }

    [Fact]
    public void A_refused_load_leaves_an_earlier_mod_of_the_same_name_alone()
    {
        var probe = new Probe();
        using var rt = probe.Runtime(ExportRefPolicy.Throw);
        rt.LoadMod(Mod("present"), new() { ["main.js"] = Entry });
        Assert.Throws<ModEntryException>(() => rt.LoadMod(Mod("absent"), new() { ["main.js"] = Entry }));

        Assert.Equal(["tick"], rt.FireHook("tick").Select(value => value.GetString()));
        Assert.NotEmpty(rt.Emit("ping"));
        Assert.Equal("kept", probe.Kept[0].Invoke().GetString());
        Assert.Equal("released", Assert.Throws<CallbackException>(() => probe.Kept[1].Invoke()).Reason);
        Assert.Equal("here", rt.InvokeModExport("alpha", "present", []).GetString());
    }
}
