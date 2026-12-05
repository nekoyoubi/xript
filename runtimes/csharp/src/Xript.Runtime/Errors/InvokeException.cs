namespace Xript.Runtime;

public class InvokeException : Exception
{
    public string Export { get; }

    /// <summary>What the export threw or rejected with, read as a handler failure; null when it raised nothing.</summary>
    internal (string Name, string Message, string? Stack)? Thrown { get; init; }

    public InvokeException(string export, string message)
        : base(message)
    {
        Export = export;
    }
}
