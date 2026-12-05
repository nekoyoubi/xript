using System.Diagnostics;
using Jint;

namespace Xript.Runtime;

/// <summary>
/// Enforces the current call's deadline inline, on the engine's own constraint checks, by
/// reading the clock. A <see cref="CancellationTokenSource.CancelAfter(TimeSpan)"/> timer needs
/// a free thread-pool thread to fire, so on a busy pool a runaway script could outlive its
/// budget by seconds; this check needs no other thread. When the deadline passes it cancels the
/// call's budget source, and the engine's cancellation constraint stops the script.
/// </summary>
/// <remarks>
/// Deadlines are measured on a script clock: the real clock less the host time accrued so far.
/// Host time accrues only on a runtime created with <see cref="RuntimeOptions.CountHostTime"/>
/// off, while a host binding runs and no script it called back into is running. Every deadline
/// in force sits on the same script clock, so host time moves all of them back together.
/// </remarks>
internal sealed class CallDeadlineConstraint : Constraint
{
    private long _deadline = long.MaxValue;
    private CancellationTokenSource? _source;
    private long _hostTicks;
    private readonly List<long?> _hostSegments = [];

    /// <summary>The clock deadlines are measured on, in <see cref="Stopwatch"/> ticks; replaceable so a test can drive time.</summary>
    internal Func<long> Clock { get; set; } = Stopwatch.GetTimestamp;

    /// <summary>Whether host time spends the budget; off leaves it out.</summary>
    internal bool CountsHostTime { get; set; } = true;

    /// <summary>The real-clock ceiling on one top-level evaluation, in ticks; zero while disarmed.</summary>
    private long _backstopTicks;
    private long _evaluationStarted;

    /// <summary>
    /// Arms a real-clock ceiling of <paramref name="ceilingMs"/> on each top-level evaluation,
    /// behind the per-call deadline. Unlike Jint's own timeout interval it is armed only once the
    /// runtime has finished building itself, so construction is never held to a mod's budget.
    /// </summary>
    internal void ArmBackstop(long ceilingMs)
    {
        _evaluationStarted = Clock();
        _backstopTicks = ceilingMs >= long.MaxValue / Stopwatch.Frequency
            ? long.MaxValue
            : Math.Max(1, ceilingMs * Stopwatch.Frequency / 1000);
    }

    private long ScriptNow() => ScriptNow(Clock());

    private long ScriptNow(long now)
    {
        if (CountsHostTime)
            return now;
        var open = _hostSegments.Count > 0 ? _hostSegments[^1] : null;
        return now - _hostTicks - (open is { } since ? now - since : 0);
    }

    /// <summary>
    /// Installs a deadline <paramref name="timeoutMs"/> from now for <paramref name="source"/>,
    /// never later than the deadline already in force, and returns the previous one so the
    /// caller can restore it.
    /// </summary>
    internal (long Deadline, CancellationTokenSource? Source) Enter(long timeoutMs, CancellationTokenSource source)
    {
        var previous = (_deadline, _source);
        var ticks = timeoutMs >= long.MaxValue / Stopwatch.Frequency
            ? long.MaxValue
            : ScriptNow() + timeoutMs * Stopwatch.Frequency / 1000;
        _deadline = Math.Min(previous._deadline, ticks);
        _source = source;
        return previous;
    }

    internal void Restore((long Deadline, CancellationTokenSource? Source) previous)
    {
        _deadline = previous.Deadline;
        _source = previous.Source;
    }

    /// <summary>Starts timing a host binding call; disposing the result stops it.</summary>
    internal IDisposable? EnterHost()
    {
        if (CountsHostTime)
            return null;
        _hostSegments.Add(Clock());
        return new HostSegment(this);
    }

    /// <summary>
    /// Stops timing the host binding call in progress while script runs inside it (a callback it
    /// calls, a call that re-enters the runtime); the returned action resumes it.
    /// </summary>
    internal Action? SuspendHost()
    {
        if (CountsHostTime || _hostSegments.Count == 0 || _hostSegments[^1] is not { } since)
            return null;
        var at = _hostSegments.Count - 1;
        _hostTicks += Clock() - since;
        _hostSegments[at] = null;
        return () =>
        {
            if (_hostSegments.Count > at)
                _hostSegments[at] = Clock();
        };
    }

    private void LeaveHost()
    {
        if (_hostSegments.Count == 0)
            return;
        var since = _hostSegments[^1];
        _hostSegments.RemoveAt(_hostSegments.Count - 1);
        if (since is { } started)
            _hostTicks += Clock() - started;
    }

    public override void Check()
    {
        var source = _source;
        if (source is null && _backstopTicks == 0)
            return;
        var now = Clock();
        if (_backstopTicks != 0 && now - _evaluationStarted > _backstopTicks)
            throw new TimeoutException();
        if (source is null || ScriptNow(now) < _deadline)
            return;
        try
        {
            source.Cancel();
        }
        catch (ObjectDisposedException)
        {
            return;
        }
        // Jint checks its cancellation constraint only every so many statements; stopping here
        // ends the call on the statement where the deadline passed.
        throw new Jint.Runtime.ExecutionCanceledException();
    }

    /// <summary>Jint calls this as each top-level evaluation starts; it restarts the backstop.</summary>
    public override void Reset()
    {
        if (_backstopTicks != 0)
            _evaluationStarted = Clock();
    }

    private sealed class HostSegment(CallDeadlineConstraint owner) : IDisposable
    {
        private bool _done;

        public void Dispose()
        {
            if (_done) return;
            _done = true;
            owner.LeaveHost();
        }
    }
}
