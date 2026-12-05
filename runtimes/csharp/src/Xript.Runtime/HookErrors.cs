using Jint;
using Jint.Native;
using Jint.Native.Object;
using Jint.Runtime;
using Jint.Runtime.Descriptors;

namespace Xript.Runtime;

/// <summary>What kind of handler threw. Held to <c>spec/hook-error-tests.json</c>.</summary>
public enum HookErrorKind
{
    /// <summary>A hook handler or a hook fill.</summary>
    Hook,

    /// <summary>An <c>events</c> subscriber.</summary>
    Event,

    /// <summary>A fragment lifecycle handler.</summary>
    Fragment,
}

/// <summary>
/// One handler failure the runtime swallowed. The fire's results are unchanged by it: the
/// handler's result still reads as <c>undefined</c>.
/// </summary>
/// <param name="Kind">What kind of handler threw.</param>
/// <param name="Id">The hook id, the event id the handler subscribed to, or the fragment id.</param>
/// <param name="Phase">The hook phase the fire named, or the fragment lifecycle; otherwise null.</param>
/// <param name="Mod">The mod that registered the handler, or null for host code.</param>
/// <param name="Name">The thrown value's <c>name</c>; <c>"Error"</c> when it has none.</param>
/// <param name="Message">The thrown value's <c>message</c>, or its text when a non-object was thrown.</param>
/// <param name="Stack">The thrown value's <c>stack</c>, when it carries one. Engine-specific text.</param>
public sealed record HookError(
    HookErrorKind Kind,
    string Id,
    string? Phase,
    string? Mod,
    string Name,
    string Message,
    string? Stack);

/// <summary>
/// A promise rejection inside the sandbox that still had no handler when the host call that
/// queued it ended, its jobs drained. Held to <c>spec/rejection-tests.json</c>.
/// </summary>
/// <param name="Mod">The mod whose code was running when the promise rejected, or null for host code.</param>
/// <param name="Name">The reason's <c>name</c>; <c>"Error"</c> when it has none.</param>
/// <param name="Message">The reason's <c>message</c>, or its text when the reason is not an object.</param>
/// <param name="Stack">The reason's <c>stack</c>, when it carries one.</param>
public sealed record UnhandledRejection(string? Mod, string Name, string Message, string? Stack);

/// <summary>Reads thrown values and delivers them to the host's sinks.</summary>
internal static class HandlerFailures
{
    /// <summary>
    /// Reads a thrown value as every runtime reads it: <c>name</c>, <c>message</c> and <c>stack</c>
    /// when each is a string, else <c>"Error"</c>, <c>""</c> and null. A getter that throws leaves its
    /// field at the default. A thrown non-object has its text as the message.
    /// </summary>
    internal static (string Name, string Message, string? Stack) Describe(JsValue thrown)
    {
        if (thrown is ObjectInstance obj)
        {
            return (
                Read(obj, "name") ?? "Error",
                Read(obj, "message") ?? "",
                Read(obj, "stack"));
        }
        string message;
        try
        {
            message = thrown.IsSymbol() ? thrown.ToString() : TypeConverter.ToString(thrown);
        }
        catch (JavaScriptException)
        {
            message = "";
        }
        return ("Error", message, null);
    }

    /// <summary>
    /// <paramref name="obj"/>'s <paramref name="key"/>, except that one found on <c>Object.prototype</c>,
    /// <c>Array.prototype</c>, or the function prototype, which every script shares, reads as
    /// <c>undefined</c>: what is there may be another mod's.
    /// </summary>
    internal static JsValue ReadUnshared(ObjectInstance obj, string key)
    {
        var intrinsics = obj.Engine.Intrinsics;
        ObjectInstance objectProto = intrinsics.Object.PrototypeObject;
        ObjectInstance arrayProto = intrinsics.Array.PrototypeObject;
        var functionProto = intrinsics.Object.Prototype;
        for (var target = obj; target is not null; target = target.Prototype)
        {
            if (ReferenceEquals(target, objectProto) || ReferenceEquals(target, arrayProto) || ReferenceEquals(target, functionProto))
                return JsValue.Undefined;
            if (target.GetOwnProperty(key) != PropertyDescriptor.Undefined) return target.Get(key, obj);
        }
        return JsValue.Undefined;
    }

    private static string? Read(ObjectInstance obj, string key)
    {
        try
        {
            var value = ReadUnshared(obj, key);
            return value.IsString() ? value.AsString() : null;
        }
        catch (JavaScriptException)
        {
            return null;
        }
    }

    /// <summary>Delivers to <paramref name="sink"/>, absorbing anything it throws.</summary>
    internal static void Deliver<T>(Action<T>? sink, T value)
    {
        if (sink is null) return;
        try
        {
            sink(value);
        }
        catch
        {
        }
    }

    internal static string? Text(JsValue value) => value.IsString() ? value.AsString() : null;
}
