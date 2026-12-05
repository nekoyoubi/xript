namespace Xript.Runtime;

/// <summary>
/// A light top-level scanner for classic-script mod entries. The engines expose no AST, so this
/// tokenizes just enough of JavaScript to tell where the top level is: it skips strings,
/// template literals (tracking their substitutions), comments, and regex literals, and it
/// tracks bracket nesting and which braces open a function body.
/// </summary>
/// <remarks>
/// The algorithm is shared by every runtime and held to <c>spec/mod-load-tests.json</c>, so it
/// must stay behaviorally identical to the other three implementations.
/// </remarks>
internal static class EntryScanner
{
    internal enum TokenKind { Ident, Num, Str, Tmpl, Regex, Punct }

    /// <param name="Text">The identifier or punctuator text; empty for literals.</param>
    /// <param name="Newline">A line break separates this token from the one before it.</param>
    /// <param name="Depth">Open brackets enclosing the token: <c>(</c>, <c>[</c>, <c>{</c>, and template substitutions.</param>
    /// <param name="FunctionDepth">Function bodies enclosing the token.</param>
    /// <param name="Owner">On a <c>)</c>: the control keyword its group follows, otherwise empty.</param>
    internal sealed record Token(TokenKind Kind, string Text, int Line, bool Newline, int Depth, int FunctionDepth, string Owner);

    private sealed record Frame(string Open, bool IsFunction, string Owner);

    private static readonly HashSet<string> ControlHeads = ["if", "while", "for", "switch", "catch", "with"];

    private static readonly HashSet<string> OperatorWords =
    [
        "return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw",
        "case", "do", "else", "yield", "await", "extends", "default",
    ];

    private static bool IsIdentStart(int code) =>
        (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code == 95 || code == 36 || code >= 128;

    private static bool IsIdentPart(int code) => IsIdentStart(code) || (code >= 48 && code <= 57);

    private static bool IsDigit(int code) => code >= 48 && code <= 57;

    private static Token? At(List<Token> tokens, int index) =>
        index >= 0 && index < tokens.Count ? tokens[index] : null;

    private static bool IsPunct(Token? token, string text) => token is { Kind: TokenKind.Punct } && token.Text == text;

    private static bool IsWord(Token? token, string text) => token is { Kind: TokenKind.Ident } && token.Text == text;

    private static bool EndsValue(Token? token, Token? before)
    {
        if (token is null) return false;
        return token.Kind switch
        {
            TokenKind.Ident => IsPunct(before, ".") || !OperatorWords.Contains(token.Text),
            TokenKind.Punct => token.Text is ")" or "]" or "}" or "++" or "--",
            _ => true,
        };
    }

    private static bool RegexAllowed(Token? prev, Token? beforePrev)
    {
        if (prev is null) return true;
        if (prev.Kind == TokenKind.Punct) return prev.Text is not (")" or "]" or "++" or "--");
        if (prev.Kind == TokenKind.Ident) return !IsPunct(beforePrev, ".") && OperatorWords.Contains(prev.Text);
        return false;
    }

    /// <summary>Splits a classic script into the tokens the top-level analyses read.</summary>
    internal static List<Token> Tokenize(string source)
    {
        var tokens = new List<Token>();
        var stack = new List<Frame>();
        var length = source.Length;
        var i = 0;
        var line = 1;
        var newline = false;
        var functionDepth = 0;

        int CodeAt(int index) => index >= 0 && index < length ? source[index] : -1;
        Token? Prev() => At(tokens, tokens.Count - 1);
        Token? BeforePrev() => At(tokens, tokens.Count - 2);

        void Push(TokenKind kind, string text, int startLine, string owner = "")
        {
            tokens.Add(new Token(kind, text, startLine, newline, stack.Count, functionDepth, owner));
            newline = false;
        }

        Frame Pop()
        {
            var top = stack[^1];
            stack.RemoveAt(stack.Count - 1);
            return top;
        }

        void ScanTemplate(int startLine)
        {
            while (i < length)
            {
                var code = CodeAt(i);
                if (code == 92)
                {
                    if (CodeAt(i + 1) == 10) line++;
                    i += 2;
                    continue;
                }
                if (code == 96)
                {
                    i++;
                    Push(TokenKind.Tmpl, "", startLine);
                    return;
                }
                if (code == 36 && CodeAt(i + 1) == 123)
                {
                    i += 2;
                    stack.Add(new Frame("${", false, ""));
                    return;
                }
                if (code == 10) line++;
                i++;
            }
            Push(TokenKind.Tmpl, "", startLine);
        }

        while (i < length)
        {
            var code = CodeAt(i);
            var next = CodeAt(i + 1);

            if (code == 10)
            {
                line++;
                newline = true;
                i++;
                continue;
            }
            if (code is 32 or 9 or 13 or 11 or 12 or 0xa0 or 0xfeff)
            {
                i++;
                continue;
            }
            if (code == 47 && next == 47)
            {
                while (i < length && CodeAt(i) != 10) i++;
                continue;
            }
            if (code == 47 && next == 42)
            {
                i += 2;
                while (i < length && !(CodeAt(i) == 42 && CodeAt(i + 1) == 47))
                {
                    if (CodeAt(i) == 10)
                    {
                        line++;
                        newline = true;
                    }
                    i++;
                }
                i += 2;
                continue;
            }
            if (code is 39 or 34)
            {
                var startLine = line;
                i++;
                while (i < length && CodeAt(i) != code && CodeAt(i) != 10)
                {
                    if (CodeAt(i) == 92)
                    {
                        if (CodeAt(i + 1) == 10) line++;
                        i += 2;
                        continue;
                    }
                    i++;
                }
                if (CodeAt(i) == code) i++;
                Push(TokenKind.Str, "", startLine);
                continue;
            }
            if (code == 96)
            {
                i++;
                ScanTemplate(line);
                continue;
            }
            if (IsIdentStart(code))
            {
                var start = i;
                while (i < length && IsIdentPart(CodeAt(i))) i++;
                Push(TokenKind.Ident, source[start..i], line);
                continue;
            }
            if (IsDigit(code) || (code == 46 && IsDigit(next)))
            {
                while (i < length && (IsIdentPart(CodeAt(i)) || CodeAt(i) == 46)) i++;
                Push(TokenKind.Num, "", line);
                continue;
            }
            if (code == 47 && RegexAllowed(Prev(), BeforePrev()))
            {
                var startLine = line;
                var inClass = false;
                i++;
                while (i < length)
                {
                    var c = CodeAt(i);
                    if (c == 10) break;
                    if (c == 92)
                    {
                        i += 2;
                        continue;
                    }
                    if (c == 91) inClass = true;
                    else if (c == 93) inClass = false;
                    else if (c == 47 && !inClass)
                    {
                        i++;
                        break;
                    }
                    i++;
                }
                while (i < length && IsIdentPart(CodeAt(i))) i++;
                Push(TokenKind.Regex, "", startLine);
                continue;
            }

            if (code == 40)
            {
                var p = Prev();
                var owner = "";
                if (p is { Kind: TokenKind.Ident } && !IsPunct(BeforePrev(), "."))
                {
                    if (ControlHeads.Contains(p.Text)) owner = p.Text;
                    else if (p.Text == "await" && IsWord(BeforePrev(), "for")) owner = "for";
                }
                Push(TokenKind.Punct, "(", line);
                stack.Add(new Frame("(", false, owner));
                i++;
                continue;
            }
            if (code == 91)
            {
                Push(TokenKind.Punct, "[", line);
                stack.Add(new Frame("[", false, ""));
                i++;
                continue;
            }
            if (code == 123)
            {
                var p = Prev();
                var isFunction = IsPunct(p, "=>") || (IsPunct(p, ")") && p!.Owner == "") || IsWord(p, "static");
                Push(TokenKind.Punct, "{", line);
                stack.Add(new Frame("{", isFunction, ""));
                if (isFunction) functionDepth++;
                i++;
                continue;
            }
            if (code is 41 or 93)
            {
                var open = code == 41 ? "(" : "[";
                var owner = "";
                if (stack.Count > 0 && stack[^1].Open == open) owner = Pop().Owner;
                Push(TokenKind.Punct, code == 41 ? ")" : "]", line, owner);
                i++;
                continue;
            }
            if (code == 125)
            {
                var top = stack.Count > 0 ? stack[^1] : null;
                if (top is { Open: "${" })
                {
                    Pop();
                    i++;
                    ScanTemplate(line);
                    continue;
                }
                if (top is { Open: "{" })
                {
                    Pop();
                    if (top.IsFunction) functionDepth--;
                }
                Push(TokenKind.Punct, "}", line);
                i++;
                continue;
            }
            if (code == 61 && next == 62)
            {
                Push(TokenKind.Punct, "=>", line);
                i += 2;
                continue;
            }
            if ((code == 43 && next == 43) || (code == 45 && next == 45))
            {
                Push(TokenKind.Punct, code == 43 ? "++" : "--", line);
                i += 2;
                continue;
            }
            Push(TokenKind.Punct, source[i].ToString(), line);
            i++;
        }

        return tokens;
    }

    private static bool StartsDeclaration(Token? prev, Token? beforePrev)
    {
        if (prev is null) return true;
        if (prev.Kind == TokenKind.Punct)
        {
            if (prev.Text == ")") return prev.Owner == "";
            return prev.Text is ";" or "}" or "]" or "++" or "--";
        }
        if (prev.Kind == TokenKind.Ident) return IsPunct(beforePrev, ".") || !OperatorWords.Contains(prev.Text);
        return true;
    }

    /// <summary>
    /// Every top-level function declared more than once in a classic script, in order of first
    /// declaration, with the line of each declaration. A declaration nested in a function or a
    /// block is not top-level.
    /// </summary>
    internal static List<(string Name, List<int> Lines)> DuplicateDeclarations(List<Token> tokens)
    {
        var order = new List<string>();
        var lines = new Dictionary<string, List<int>>(StringComparer.Ordinal);
        for (var k = 0; k < tokens.Count; k++)
        {
            var token = tokens[k];
            if (token.Kind != TokenKind.Ident || token.Text != "function" || token.Depth != 0) continue;
            var before = k - 1;
            if (IsWord(At(tokens, before), "async") && !IsPunct(At(tokens, before - 1), ".")) before--;
            if (!StartsDeclaration(At(tokens, before), At(tokens, before - 1))) continue;
            var at = k + 1;
            if (IsPunct(At(tokens, at), "*")) at++;
            var name = At(tokens, at);
            if (name is not { Kind: TokenKind.Ident }) continue;
            if (lines.TryGetValue(name.Text, out var seen))
            {
                seen.Add(name.Line);
            }
            else
            {
                lines[name.Text] = [name.Line];
                order.Add(name.Text);
            }
        }
        return order.Where(name => lines[name].Count > 1).Select(name => (name, lines[name])).ToList();
    }

    private static bool IsOpen(Token token) => token.Kind == TokenKind.Punct && token.Text is "(" or "[" or "{";

    private static bool IsClose(Token token) => token.Kind == TokenKind.Punct && token.Text is ")" or "]" or "}";

    private static bool StartsStatement(Token token)
    {
        if (token.Kind == TokenKind.Ident) return token.Text is not ("in" or "of" or "instanceof");
        if (token.Kind is TokenKind.Num or TokenKind.Str) return true;
        return token.Kind == TokenKind.Punct && token.Text is "{" or "++" or "--" or "!" or "~";
    }

    private static int SkipExpression(List<Token> tokens, int k, bool stopAtBreak)
    {
        var local = 0;
        for (; k < tokens.Count; k++)
        {
            var token = tokens[k];
            if (local == 0)
            {
                if (stopAtBreak && token.Newline && EndsValue(At(tokens, k - 1), At(tokens, k - 2)) && StartsStatement(token)) return k;
                if (IsPunct(token, ",") || IsPunct(token, ";")) return k;
            }
            if (IsOpen(token)) local++;
            else if (IsClose(token))
            {
                if (local == 0) return k;
                local--;
            }
        }
        return k;
    }

    private static int SkipBracketed(List<Token> tokens, int k)
    {
        var local = 0;
        for (; k < tokens.Count; k++)
        {
            if (IsOpen(tokens[k])) local++;
            else if (IsClose(tokens[k]))
            {
                local--;
                if (local == 0) return k + 1;
            }
        }
        return k;
    }

    private static int SkipSpread(List<Token> tokens, int k)
    {
        while (IsPunct(At(tokens, k), ".")) k++;
        return k;
    }

    /// <summary>
    /// How deep a destructuring pattern the scan follows. The walk recurses once per level, and
    /// a stack overflow ends a .NET process outright, so past this depth the target scans as no
    /// binding at all and the engine is left to judge the source.
    /// </summary>
    internal const int MaxPatternDepth = 256;

    private static int BindingTarget(List<Token> tokens, int k, List<string> names, int depth = 0)
    {
        var token = At(tokens, k);
        if (token is null) return k;
        if (token.Kind == TokenKind.Ident)
        {
            names.Add(token.Text);
            return k + 1;
        }
        if (depth >= MaxPatternDepth) return k;
        if (IsPunct(token, "[")) return ArrayPattern(tokens, k + 1, names, depth + 1);
        if (IsPunct(token, "{")) return ObjectPattern(tokens, k + 1, names, depth + 1);
        return k;
    }

    private static int ArrayPattern(List<Token> tokens, int k, List<string> names, int depth)
    {
        while (k < tokens.Count)
        {
            if (IsPunct(At(tokens, k), "]")) return k + 1;
            if (IsPunct(At(tokens, k), ","))
            {
                k++;
                continue;
            }
            k = SkipSpread(tokens, k);
            var after = BindingTarget(tokens, k, names, depth);
            k = after == k ? Math.Max(SkipExpression(tokens, k, false), k + 1) : after;
            if (IsPunct(At(tokens, k), "=")) k = SkipExpression(tokens, k + 1, false);
        }
        return k;
    }

    private static int ObjectPattern(List<Token> tokens, int k, List<string> names, int depth)
    {
        while (k < tokens.Count)
        {
            var token = tokens[k];
            if (IsPunct(token, "}")) return k + 1;
            if (IsPunct(token, ","))
            {
                k++;
                continue;
            }
            if (IsPunct(token, "."))
            {
                k = SkipSpread(tokens, k);
                var after = BindingTarget(tokens, k, names, depth);
                k = after == k ? Math.Max(SkipExpression(tokens, k, false), k + 1) : after;
            }
            else
            {
                string? key = null;
                if (token.Kind == TokenKind.Ident)
                {
                    key = token.Text;
                    k++;
                }
                else if (token.Kind is TokenKind.Str or TokenKind.Num)
                {
                    k++;
                }
                else if (IsPunct(token, "["))
                {
                    k = SkipBracketed(tokens, k);
                }
                else
                {
                    k = Math.Max(SkipExpression(tokens, k, false), k + 1);
                    continue;
                }
                if (IsPunct(At(tokens, k), ":"))
                {
                    k++;
                    var after = BindingTarget(tokens, k, names, depth);
                    k = after == k ? Math.Max(SkipExpression(tokens, k, false), k + 1) : after;
                }
                else if (key is not null)
                {
                    names.Add(key);
                }
            }
            if (IsPunct(At(tokens, k), "=")) k = SkipExpression(tokens, k + 1, false);
        }
        return k;
    }

    /// <summary>
    /// The names a top-level <c>var</c> assigns: every declarator outside any function body,
    /// block or not, that carries an initializer or heads a <c>for</c>-<c>in</c>/<c>of</c> loop.
    /// A declarator with neither assigns nothing.
    /// </summary>
    internal static List<string> TopLevelVarAssignments(List<Token> tokens)
    {
        var assigned = new List<string>();
        for (var k = 0; k < tokens.Count; k++)
        {
            var token = tokens[k];
            if (token.Kind != TokenKind.Ident || token.Text != "var" || token.FunctionDepth != 0) continue;
            if (IsPunct(At(tokens, k - 1), ".") || IsPunct(At(tokens, k + 1), ":")) continue;
            var at = k + 1;
            while (at < tokens.Count)
            {
                var names = new List<string>();
                var after = BindingTarget(tokens, at, names);
                if (after == at) break;
                at = after;
                var assigns = false;
                if (IsPunct(At(tokens, at), "="))
                {
                    assigns = true;
                    at = SkipExpression(tokens, at + 1, true);
                }
                else if (IsWord(At(tokens, at), "in") || IsWord(At(tokens, at), "of"))
                {
                    assigns = true;
                }
                if (assigns)
                {
                    foreach (var name in names)
                        if (!assigned.Contains(name)) assigned.Add(name);
                }
                if (!IsPunct(At(tokens, at), ",")) break;
                at++;
            }
        }
        return assigned;
    }
}
