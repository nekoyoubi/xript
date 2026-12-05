using System.Text;

namespace Xript.Runtime;

/// <summary>
/// Finds the first CommonJS artifact in a mod's entry source. String literals, regular expression
/// literals, template text and comments are blanked first, so the words inside quoted text or a
/// comment never count, while a template's substitutions are still read as code. The rules are the
/// Rust runtime's, character for character: a <c>require(</c> call that is not a member access,
/// any <c>module.exports</c>, and an assignment to <c>exports.&lt;name&gt;</c> or
/// <c>exports[...]</c>; reading <c>exports.x</c> is not an artifact.
/// </summary>
internal static class CommonJsDetector
{
    internal static string? Detect(string source)
    {
        var stripped = StripStringsAndComments(source);
        if (ContainsRequireCall(stripped))
            return "require()";
        if (stripped.Contains("module.exports", StringComparison.Ordinal))
            return "module.exports";
        if (ContainsExportsAssignment(stripped))
            return "exports.x";
        return null;
    }

    private static bool IsIdentChar(char c) => c is (>= 'a' and <= 'z') or (>= 'A' and <= 'Z') or (>= '0' and <= '9') or '_' or '$';

    private static bool ContainsRequireCall(string source)
    {
        const string word = "require";
        for (var at = source.IndexOf(word, StringComparison.Ordinal); at != -1; at = source.IndexOf(word, at + word.Length, StringComparison.Ordinal))
        {
            var beforeOk = at == 0 || (!IsIdentChar(source[at - 1]) && !FollowsMemberDot(source, at));
            var after = at + word.Length;
            while (after < source.Length && (source[after] == ' ' || source[after] == '\t'))
                after++;
            if (beforeOk && after < source.Length && source[after] == '(')
                return true;
        }
        return false;
    }

    /// <summary>True when the nearest non-whitespace character before <paramref name="at"/> is a <c>.</c>, so the name there is a member access.</summary>
    private static bool FollowsMemberDot(string source, int at)
    {
        for (var i = at - 1; i >= 0; i--)
        {
            if (source[i] is ' ' or '\t' or '\r' or '\n')
                continue;
            return source[i] == '.';
        }
        return false;
    }

    private static bool ContainsExportsAssignment(string source)
    {
        const string word = "exports";
        for (var at = source.IndexOf(word, StringComparison.Ordinal); at != -1; at = source.IndexOf(word, at + word.Length, StringComparison.Ordinal))
        {
            var beforeOk = at == 0 || (source[at - 1] != '.' && !IsIdentChar(source[at - 1]));
            if (beforeOk && ExportsMemberIsAssigned(source, at + word.Length))
                return true;
        }
        return false;
    }

    /// <summary>Whether a bare <c>exports</c> ending at <paramref name="after"/> is assigned through <c>.&lt;name&gt; =</c> or <c>[...] =</c>.</summary>
    private static bool ExportsMemberIsAssigned(string source, int after)
    {
        if (after >= source.Length)
            return false;
        if (source[after] == '.')
        {
            var i = after + 1;
            while (i < source.Length && IsIdentChar(source[i]))
                i++;
            return AssignmentFollows(source, i);
        }
        if (source[after] == '[')
        {
            var depth = 1;
            var i = after + 1;
            while (i < source.Length && depth > 0)
            {
                if (source[i] == '[') depth++;
                else if (source[i] == ']') depth--;
                i++;
            }
            return AssignmentFollows(source, i);
        }
        return false;
    }

    private static bool AssignmentFollows(string source, int i)
    {
        while (i < source.Length && source[i] is ' ' or '\t' or '\n' or '\r')
            i++;
        return i < source.Length && source[i] == '=' && (i + 1 >= source.Length || source[i + 1] != '=');
    }

    /// <summary>The words after which a <c>/</c> starts a regular expression rather than dividing.</summary>
    private static readonly HashSet<string> RegexAfterWords = new(StringComparer.Ordinal)
    {
        "return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await",
    };

    /// <summary>
    /// Whether a <c>/</c> after <paramref name="last"/>, the last code character, with
    /// <paramref name="word"/> the identifier or number it ended, starts a regular expression.
    /// </summary>
    private static bool RegexAllowed(char last, string word)
    {
        if (last == '\0') return true;
        if (IsIdentChar(last)) return RegexAfterWords.Contains(word);
        return last is not (')' or ']');
    }

    /// <summary>The index just past the regular expression literal starting at <paramref name="start"/>, or -1 when none closes on its line.</summary>
    private static int RegexEnd(string source, int start)
    {
        var inClass = false;
        for (var i = start + 1; i < source.Length; i++)
        {
            var c = source[i];
            if (c is '\n' or '\r') return -1;
            if (c == '\\') { i++; continue; }
            if (c == '[') inClass = true;
            else if (c == ']') inClass = false;
            else if (c == '/' && !inClass)
            {
                i++;
                while (i < source.Length && IsIdentChar(source[i])) i++;
                return i;
            }
        }
        return -1;
    }

    /// <summary>
    /// Blanks the contents of string literals, regular expression literals, template text and
    /// comments with spaces, keeping line breaks. A template's <c>${...}</c> substitutions stay
    /// code and are scanned as code, nested templates included, on an explicit stack so the
    /// depth of the input never reaches the call stack.
    /// </summary>
    private static string StripStringsAndComments(string source)
    {
        var output = new StringBuilder(source.Length);
        var substitutions = new Stack<int>();
        var inTemplate = false;
        var last = '\0';
        var word = new StringBuilder();
        var i = 0;

        void Blank(int from, int to)
        {
            for (var k = from; k < to; k++)
                output.Append(source[k] == '\n' ? '\n' : ' ');
        }

        void Value()
        {
            last = 'a';
            word.Clear();
        }

        while (i < source.Length)
        {
            var c = source[i];
            if (inTemplate)
            {
                if (c == '\\' && i + 1 < source.Length)
                {
                    Blank(i, i + 2);
                    i += 2;
                }
                else if (c == '`')
                {
                    output.Append(' ');
                    i++;
                    inTemplate = false;
                    Value();
                }
                else if (c == '$' && i + 1 < source.Length && source[i + 1] == '{')
                {
                    output.Append("  ");
                    i += 2;
                    substitutions.Push(0);
                    inTemplate = false;
                    last = '{';
                    word.Clear();
                }
                else
                {
                    Blank(i, i + 1);
                    i++;
                }
                continue;
            }
            if (substitutions.Count > 0 && c is '{' or '}')
            {
                var depth = substitutions.Pop();
                if (c == '}' && depth == 0)
                {
                    output.Append(' ');
                    i++;
                    inTemplate = true;
                    continue;
                }
                substitutions.Push(c == '{' ? depth + 1 : depth - 1);
            }
            if (c == '/' && i + 1 < source.Length && source[i + 1] == '/')
            {
                while (i < source.Length && source[i] != '\n')
                {
                    output.Append(' ');
                    i++;
                }
            }
            else if (c == '/' && i + 1 < source.Length && source[i + 1] == '*')
            {
                output.Append("  ");
                i += 2;
                while (i < source.Length && !(source[i] == '*' && i + 1 < source.Length && source[i + 1] == '/'))
                {
                    output.Append(source[i] == '\n' ? '\n' : ' ');
                    i++;
                }
                if (i < source.Length)
                {
                    output.Append("  ");
                    i += 2;
                }
            }
            else if (c == '`')
            {
                output.Append(' ');
                i++;
                inTemplate = true;
            }
            else if (c is '"' or '\'')
            {
                output.Append(' ');
                i++;
                while (i < source.Length && source[i] != c)
                {
                    if (source[i] == '\\' && i + 1 < source.Length)
                    {
                        Blank(i, i + 2);
                        i += 2;
                        continue;
                    }
                    Blank(i, i + 1);
                    i++;
                }
                if (i < source.Length)
                {
                    output.Append(' ');
                    i++;
                }
                Value();
            }
            else if (c == '/' && RegexAllowed(last, word.ToString()) && RegexEnd(source, i) is var end and > 0)
            {
                Blank(i, end);
                i = end;
                Value();
            }
            else
            {
                var continuesWord = output.Length > 0 && IsIdentChar(output[^1]) && word.Length > 0;
                output.Append(c);
                i++;
                if (IsIdentChar(c))
                {
                    if (!continuesWord) word.Clear();
                    word.Append(c);
                    last = c;
                }
                else if (c is not (' ' or '\t' or '\n' or '\r'))
                {
                    word.Clear();
                    last = c;
                }
            }
        }
        return output.ToString();
    }
}
