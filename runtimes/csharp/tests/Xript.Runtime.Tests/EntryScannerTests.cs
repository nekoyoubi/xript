using Xript.Runtime;

namespace Xript.Runtime.Tests;

/// <summary>The top-level entry scanner and the CommonJS detector, below the corpus.</summary>
public class EntryScannerTests
{
    private static List<(string Name, List<int> Lines)> Duplicates(string source) =>
        EntryScanner.DuplicateDeclarations(EntryScanner.Tokenize(source));

    private static List<string> VarAssignments(string source) =>
        EntryScanner.TopLevelVarAssignments(EntryScanner.Tokenize(source));

    [Fact]
    public void A_Destructuring_Pattern_Nested_Past_Any_Stack_Scans_Without_Overflow()
    {
        Assert.Empty(VarAssignments("var " + new string('[', 200000)));
        Assert.Empty(VarAssignments("var " + string.Concat(Enumerable.Repeat("{a:", 200000))));
        Assert.Equal(["probe"], VarAssignments(new string('[', 3) + "]]]; var [[[probe]]] = x"));
    }

    [Fact]
    public void A_Mod_Whose_Entry_Nests_A_Pattern_Absurdly_Deep_Fails_To_Load_Without_Killing_The_Host()
    {
        using var rt = XriptRuntime.Create("""{ "xript": "0.10", "name": "deep", "bindings": { "probe": { "description": "d" } } }""");
        Assert.Throws<ModEntryException>(() => rt.LoadMod(
            """{ "xript": "0.10", "name": "deep", "version": "1.0.0", "entry": "main.js" }""",
            new() { ["main.js"] = "var " + new string('[', 200000) }));
        Assert.Equal(2, rt.Execute("1 + 1").Value.GetInt32());
    }

    [Fact]
    public void Reports_Each_Duplicate_With_Its_Lines()
    {
        var found = Assert.Single(Duplicates("function a() {}\n\nfunction a() {}"));
        Assert.Equal("a", found.Name);
        Assert.Equal([1, 3], found.Lines);
    }

    [Fact]
    public void Ignores_Declarations_Nested_In_Functions_Blocks_And_Literals()
    {
        Assert.Empty(Duplicates("function f() { function a() {} function a() {} }"));
        Assert.Empty(Duplicates("{ function a() {} } function a() {}"));
        Assert.Empty(Duplicates("var s = `${ `function a() {}` }`; // function a() {}\nfunction a() {}"));
        Assert.Empty(Duplicates("x = function a() {}; function a() {}"));
    }

    [Fact]
    public void A_Line_Continuation_In_A_String_Still_Counts_The_Line()
    {
        var found = Assert.Single(Duplicates("var s = 'a\\\nb';\nfunction a() {}\nfunction a() {}"));
        Assert.Equal([3, 4], found.Lines);
    }

    [Fact]
    public void Collects_Every_Assigning_Top_Level_Var()
    {
        Assert.Equal(["a", "b", "c", "d"], VarAssignments("var a = 1, b = 2; if (x) { var c = 3; } for (var d of e) {}"));
        Assert.Equal(["x", "y", "z"], VarAssignments("var { p: x, y = 1, ...z } = o;"));
        Assert.Equal(["first", "rest"], VarAssignments("var [first, , ...rest] = list;"));
    }

    [Fact]
    public void Skips_Declarators_That_Assign_Nothing_And_Vars_Inside_Functions()
    {
        Assert.Empty(VarAssignments("var a;"));
        Assert.Empty(VarAssignments("function f() { var a = 1; } var g = () => { var b = 2; };").Where(n => n != "g"));
        Assert.Equal(["a", "b"], VarAssignments("var a = 1\nvar b = 2"));
    }

    [Theory]
    [InlineData("quest.require('a');")]
    [InlineData("quest?.require('a');")]
    [InlineData("quest. require('a');")]
    [InlineData("quest\n\t.require('a');")]
    [InlineData("$require('a');")]
    [InlineData("requirement('a');")]
    public void A_Member_Or_Longer_Name_Is_Not_A_Require_Call(string source)
    {
        Assert.Null(CommonJsDetector.Detect(source));
    }

    [Theory]
    [InlineData("var fs = require('fs');")]
    [InlineData("require ('fs');")]
    [InlineData("x = [require('a')];")]
    public void A_Bare_Require_Call_Is_CommonJs(string source)
    {
        Assert.Equal("require()", CommonJsDetector.Detect(source));
    }

    [Theory]
    [InlineData("var r = /\"/g; module.exports = r;", "module.exports")]
    [InlineData("var r = /'/; exports.x = 1;", "exports.x")]
    [InlineData("var r = /[/\"]/; module.exports = r;", "module.exports")]
    [InlineData("function f() { return /`/.test(s); } module.exports = f;", "module.exports")]
    [InlineData("var s = `${require('fs')}`;", "require()")]
    [InlineData("var s = `a ${ `b ${ { k: require('fs') }.k } c` } d`;", "require()")]
    [InlineData("var s = `${ '}' + require('x') }`;", "require()")]
    public void A_Quote_In_A_Regex_Or_Code_In_A_Substitution_Cannot_Hide_CommonJs(string source, string expected)
    {
        Assert.Equal(expected, CommonJsDetector.Detect(source));
    }

    [Theory]
    [InlineData("var half = total / 2; var s = 'module.exports';")]
    [InlineData("var r = a / b / c; // require('fs')")]
    [InlineData("var s = `module.exports ${x} require('fs')`;")]
    [InlineData("var r = /module.exports/; var t = /require\\(/;")]
    [InlineData("var x = (a) / 2; y = arr[0] / 3; z = `${a}` / 2;")]
    public void Text_In_Strings_Templates_And_Regexes_Is_Not_CommonJs(string source)
    {
        Assert.Null(CommonJsDetector.Detect(source));
    }

    [Fact]
    public void Templates_Nested_Past_Any_Stack_Scan_Without_Overflow()
    {
        var deep = string.Concat(Enumerable.Repeat("`${", 100000)) + "require('fs')";
        Assert.Equal("require()", CommonJsDetector.Detect(deep));
    }

    [Theory]
    [InlineData("console")]
    [InlineData("events")]
    [InlineData("xript")]
    [InlineData("hooks")]
    public void A_Top_Level_Var_Over_A_Runtime_Global_Is_Refused(string name)
    {
        using var rt = XriptRuntime.Create("""{ "xript": "0.10", "name": "host" }""");
        var error = Assert.Throws<ModEntryException>(() => rt.LoadMod(
            """{ "xript": "0.10", "name": "mod", "version": "1.0.0", "entry": "main.js" }""",
            new() { ["main.js"] = $"var {name} = 3;" }));
        Assert.Contains($"'{name}' is a runtime global and is read-only", error.Message);
    }

    [Fact]
    public void A_Top_Level_Var_Over_Events_In_Host_Events_Mode_Gets_The_Binding_Message()
    {
        var bindings = new HostBindings();
        bindings.AddFunction("events", _ => System.Text.Json.JsonSerializer.SerializeToElement<object?>(null));
        using var rt = XriptRuntime.Create(
            """{ "xript": "0.10", "name": "host", "bindings": { "events": { "description": "The host's own bus." } } }""",
            new RuntimeOptions { HostEvents = true, HostBindings = bindings });
        var error = Assert.Throws<ModEntryException>(() => rt.LoadMod(
            """{ "xript": "0.10", "name": "mod", "version": "1.0.0", "entry": "main.js" }""",
            new() { ["main.js"] = "var events = 3;" }));
        Assert.Contains("'events' is read-only: it is a host binding", error.Message);
    }
}
