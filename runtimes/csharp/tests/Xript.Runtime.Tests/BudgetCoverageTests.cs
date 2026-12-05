using System.Diagnostics;
using System.Text.Json;

namespace Xript.Runtime.Tests;

/// <summary>
/// Every public entry point that runs script does so under a call budget, and no Jint limit
/// exception reaches the host raw.
/// </summary>
public class BudgetCoverageTests
{
    private static string Manifest(int timeoutMs, string extraLimits = "") => $$"""
        {
            "xript": "0.10",
            "name": "budget-probe",
            "limits": { "timeout_ms": {{timeoutMs}}{{extraLimits}} },
            "slots": [ { "id": "step", "accepts": ["application/x-xript-hook"], "description": "A hook slot." } ]
        }
        """;

    private const string ModuleMod = """
        { "xript": "0.10", "name": "spinner", "version": "1.0.0", "entry": { "script": "main.js", "format": "module" } }
        """;

    private static readonly RuntimeOptions HostTimeOff = new() { CountHostTime = false };

    private static void FinishesWithin(int milliseconds, Action action)
    {
        var task = Task.Run(action);
        Assert.True(task.Wait(milliseconds), $"did not finish within {milliseconds} ms");
        task.GetAwaiter().GetResult();
    }

    [Fact]
    public void A_runaway_module_entry_stops_at_its_budget_with_host_time_off()
    {
        FinishesWithin(10000, () =>
        {
            using var rt = XriptRuntime.Create(Manifest(200), HostTimeOff);
            var error = Assert.Throws<ExecutionLimitException>(() =>
                rt.LoadMod(ModuleMod, new() { ["main.js"] = "while (true) {}" }));
            Assert.Equal("timeout_ms", error.Limit);
        });
    }

    [Fact]
    public void A_runaway_fragment_handler_surfaces_as_a_limit_with_host_time_off()
    {
        FinishesWithin(10000, () =>
        {
            using var rt = XriptRuntime.Create(Manifest(200), HostTimeOff);
            rt.Execute("hooks.fragment.mount('panel', function () { while (true) {} });");
            var error = Assert.Throws<ExecutionLimitException>(() => rt.FireFragmentHook("panel", "mount"));
            Assert.Equal("timeout_ms", error.Limit);
        });
    }

    [Fact]
    public void A_throwing_fragment_handler_is_still_swallowed_and_reported()
    {
        var heard = new List<HookError>();
        using var rt = XriptRuntime.Create(Manifest(1000), new RuntimeOptions { OnHookError = heard.Add });
        rt.Execute("hooks.fragment.mount('panel', function () { throw new RangeError('bad mount'); });");
        Assert.Empty(rt.FireFragmentHook("panel", "mount"));
        var error = Assert.Single(heard);
        Assert.Equal(HookErrorKind.Fragment, error.Kind);
        Assert.Equal("RangeError", error.Name);
    }

    [Fact]
    public void A_host_cancellation_reaches_a_fragment_fire()
    {
        using var source = new CancellationTokenSource();
        using var rt = XriptRuntime.Create(Manifest(1000), new RuntimeOptions { Cancellation = source.Token });
        rt.Execute("hooks.fragment.mount('panel', function (data, ui) { ui.setText('#a', 'x'); });");
        source.Cancel();
        Assert.Throws<ExecutionCancelledException>(() => rt.FireFragmentHook("panel", "mount"));
    }

    [Fact]
    public void Construction_is_never_held_to_the_mods_timeout()
    {
        for (var i = 0; i < 25; i++)
        {
            using var rt = XriptRuntime.Create(Manifest(1));
            var error = Assert.Throws<ExecutionLimitException>(() => rt.Execute("while (true) {}"));
            Assert.Equal("timeout_ms", error.Limit);
        }
    }

    [Fact]
    public void A_cancelled_token_lets_construction_finish_and_refuses_the_first_call()
    {
        using var source = new CancellationTokenSource();
        source.Cancel();
        using var rt = XriptRuntime.Create(Manifest(1000), new RuntimeOptions { Cancellation = source.Token });
        Assert.Throws<ExecutionCancelledException>(() => rt.Execute("1"));
        Assert.Throws<ExecutionCancelledException>(() => rt.CancelOwned(null));
    }

    private static XriptRuntime WithExport(string manifest, string body)
    {
        var rt = XriptRuntime.Create(manifest);
        rt.LoadMod("""
            { "xript": "0.10", "name": "worker", "version": "1.0.0",
              "entry": { "script": "main.js", "exports": { "work": { "description": "Works." } } } }
            """, new() { ["main.js"] = $"xript.exports.register('work', function () {{ {body} }});" });
        return rt;
    }

    [Fact]
    public void An_exports_recursion_overflow_surfaces_as_a_stack_limit()
    {
        using var rt = WithExport(Manifest(5000, ", \"max_stack_depth\": 64"), "function r(n) { return r(n + 1); } return r(0);");
        var error = Assert.Throws<ExecutionLimitException>(() => rt.InvokeModExport("worker", "work", []));
        Assert.Equal("max_stack_depth", error.Limit);
    }

    [Fact]
    public void An_exports_memory_overrun_surfaces_as_a_memory_limit()
    {
        using var rt = WithExport(Manifest(10000, ", \"memory_mb\": 4"), "var a = []; while (true) { a.push(new Array(10000)); }");
        var error = Assert.Throws<ExecutionLimitException>(() => rt.InvokeExport("work", []));
        Assert.Equal("memory_mb", error.Limit);
    }

    private const string FillMod = """
        { "xript": "0.10", "name": "gamma", "version": "1.0.0",
          "entry": { "script": "main.js", "exports": { "onStep": { "description": "Steps." } } },
          "fills": { "step": [ { "handler": "onStep" } ] } }
        """;

    [Fact]
    public void A_hook_fill_reports_what_its_export_threw()
    {
        var heard = new List<HookError>();
        using var rt = XriptRuntime.Create(Manifest(1000), new RuntimeOptions { OnHookError = heard.Add });
        rt.LoadMod(FillMod, new() { ["main.js"] = "xript.exports.register('onStep', function () { throw new TypeError('fill broke'); });" });
        rt.FireHook("step");
        var error = Assert.Single(heard);
        Assert.Equal("TypeError", error.Name);
        Assert.Equal("fill broke", error.Message);
        Assert.NotNull(error.Stack);
        Assert.Equal("gamma", error.Mod);
    }

    [Fact]
    public void A_hook_fill_reports_what_its_promise_rejected_with()
    {
        var heard = new List<HookError>();
        using var rt = XriptRuntime.Create(Manifest(1000), new RuntimeOptions { OnHookError = heard.Add });
        rt.LoadMod(FillMod, new() { ["main.js"] = "xript.exports.register('onStep', async function () { throw new RangeError('fill rejected'); });" });
        rt.FireHook("step");
        var error = Assert.Single(heard);
        Assert.Equal("RangeError", error.Name);
        Assert.Equal("fill rejected", error.Message);
    }

    [Fact]
    public void An_unhandled_rejection_is_reported_at_the_end_of_a_module_entry()
    {
        var heard = new List<UnhandledRejection>();
        using var rt = XriptRuntime.Create(Manifest(1000), new RuntimeOptions { OnUnhandledRejection = heard.Add });
        rt.LoadMod(ModuleMod, new() { ["main.js"] = "Promise.reject(new Error('lost in load'));" });
        var rejection = Assert.Single(heard);
        Assert.Equal("lost in load", rejection.Message);
        Assert.Equal("spinner", rejection.Mod);
    }

    [Fact]
    public void An_unhandled_rejection_is_reported_at_the_end_of_a_fragment_fire()
    {
        var heard = new List<UnhandledRejection>();
        using var rt = XriptRuntime.Create(Manifest(1000), new RuntimeOptions { OnUnhandledRejection = heard.Add });
        rt.Execute("hooks.fragment.mount('panel', function () { Promise.reject(new Error('lost in mount')); });");
        heard.Clear();
        rt.FireFragmentHook("panel", "mount");
        Assert.Equal("lost in mount", Assert.Single(heard).Message);
    }

    [Fact]
    public void Reading_a_rejection_reason_runs_under_the_budget_with_host_time_off()
    {
        FinishesWithin(10000, () =>
        {
            var heard = new List<UnhandledRejection>();
            using var rt = XriptRuntime.Create(Manifest(200), new RuntimeOptions { CountHostTime = false, OnUnhandledRejection = heard.Add });
            rt.Execute("Promise.reject({ get message() { while (true) {} } }); 1");
            Assert.Equal("", Assert.Single(heard).Message);
        });
    }

    [Fact]
    public void A_catastrophic_regex_stops_near_the_calls_budget()
    {
        using var rt = XriptRuntime.Create(Manifest(200));
        var clock = Stopwatch.StartNew();
        var error = Assert.Throws<ExecutionLimitException>(() =>
            rt.Execute("/(a+)+$/.test('a'.repeat(40) + 'b')"));
        Assert.Equal("timeout_ms", error.Limit);
        Assert.True(clock.ElapsedMilliseconds < 3000, $"took {clock.ElapsedMilliseconds} ms");
    }

    [Fact]
    public void A_catastrophic_regex_stops_near_the_budget_with_host_time_off()
    {
        using var rt = XriptRuntime.Create(Manifest(200), HostTimeOff);
        var clock = Stopwatch.StartNew();
        Assert.Throws<ExecutionLimitException>(() => rt.Execute("/(a+)+$/.test('a'.repeat(40) + 'b')"));
        Assert.True(clock.ElapsedMilliseconds < 3000, $"took {clock.ElapsedMilliseconds} ms");
    }

    [Fact]
    public void A_runtime_stays_usable_after_a_regex_timeout()
    {
        using var rt = XriptRuntime.Create(Manifest(1000));
        Assert.Throws<ExecutionLimitException>(() => rt.Execute("/(a+)+$/.test('a'.repeat(40) + 'b')"));
        var result = rt.Execute("/(a+)+$/.test('a'.repeat(18) + 'b')");
        Assert.Equal(JsonValueKind.False, result.Value.ValueKind);
    }
}
