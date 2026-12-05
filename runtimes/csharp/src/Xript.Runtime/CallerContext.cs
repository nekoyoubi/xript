namespace Xript.Runtime;

/// <summary>
/// Which mod is running right now, for one runtime. Pushed while a mod's entry runs, while an
/// export a mod owns is invoked, while each hook and event handler a mod registered runs, and
/// while a retained callback runs on behalf of the mod that supplied it. <c>null</c> is code the
/// host ran directly.
/// </summary>
internal sealed class CallerContext
{
    private readonly List<string?> _stack = [];
    private readonly object _gate = new();

    /// <summary>
    /// Called by a sandbox-side dispatch loop as it is about to leave a handler's frame, with the
    /// depth that frame sits at, so the jobs the handler queued can run while it is still open.
    /// </summary>
    internal Action<int>? HandlerLeaving { get; set; }

    /// <summary>The mod running right now, or <c>null</c> for host-run code.</summary>
    public string? Current
    {
        get
        {
            lock (_gate)
                return _stack.Count == 0 ? null : _stack[^1];
        }
    }

    /// <summary>Runs as <paramref name="modId"/> until the returned frame is disposed.</summary>
    public IDisposable Enter(string? modId)
    {
        Push(modId);
        return new Frame(this);
    }

    internal void Push(string? modId)
    {
        lock (_gate)
            _stack.Add(string.IsNullOrEmpty(modId) ? null : modId);
    }

    /// <summary>
    /// Called as a handler of a mod other than the one whose frame it opens over is about to run,
    /// before its frame is entered. The runtime queues its marker job here.
    /// </summary>
    internal Action? ForeignHandlerEntering { get; set; }

    /// <summary>
    /// Enters a hook, event, or fragment handler's frame. When the handler's mod differs from the
    /// frame below, <see cref="ForeignHandlerEntering"/> runs first, so the marker job it queues
    /// sits ahead of every job the handler queues.
    /// </summary>
    internal void PushHandler(string? modId)
    {
        var id = string.IsNullOrEmpty(modId) ? null : modId;
        bool foreign;
        lock (_gate)
            foreign = _stack.Count > 0 && _stack[^1] != id;
        if (foreign)
            ForeignHandlerEntering?.Invoke();
        Push(id);
    }

    /// <summary>
    /// Switches the innermost frame to no mod, for the rest of its life. The marker job does
    /// this as the queue reaches it, so every job behind it runs as no mod.
    /// </summary>
    internal void DemoteInnermost()
    {
        lock (_gate)
        {
            if (_stack.Count > 0)
                _stack[^1] = null;
        }
    }

    internal void Pop()
    {
        lock (_gate)
        {
            if (_stack.Count > 0)
                _stack.RemoveAt(_stack.Count - 1);
        }
    }

    /// <summary>How many frames are open, for <see cref="UnwindTo"/>.</summary>
    internal int Depth
    {
        get
        {
            lock (_gate)
                return _stack.Count;
        }
    }

    /// <summary>
    /// Drops every frame above <paramref name="depth"/>. An execution limit stops a script
    /// without running the <c>finally</c> blocks it was inside, so the outermost entry restores
    /// the stack rather than leave a frame that would misattribute later calls.
    /// </summary>
    internal void UnwindTo(int depth)
    {
        lock (_gate)
        {
            if (_stack.Count > depth)
                _stack.RemoveRange(depth, _stack.Count - depth);
        }
    }

    private sealed class Frame(CallerContext context) : IDisposable
    {
        private bool _popped;

        public void Dispose()
        {
            if (_popped) return;
            _popped = true;
            context.Pop();
        }
    }
}
