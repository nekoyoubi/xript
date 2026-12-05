use crate::error::XriptError;

/// A CommonJS artifact discovered in a mod entry source. The variant maps to the
/// stable `artifact` token surfaced in [`XriptError::CommonJsDetected`].
pub fn detect_commonjs(source: &str) -> Option<&'static str> {
    let stripped = strip_strings_and_comments(source);
    if contains_require_call(&stripped) {
        return Some("require()");
    }
    if stripped.contains("module.exports") {
        return Some("module.exports");
    }
    if contains_exports_assignment(&stripped) {
        return Some("exports.x");
    }
    None
}

fn contains_require_call(source: &str) -> bool {
    let bytes = source.as_bytes();
    let mut idx = 0;
    while let Some(found) = source[idx..].find("require") {
        let pos = idx + found;
        let before_ok = pos == 0 || (!is_ident_char(bytes[pos - 1]) && !follows_member_dot(bytes, pos));
        let mut after = pos + "require".len();
        while after < bytes.len() && (bytes[after] == b' ' || bytes[after] == b'\t') {
            after += 1;
        }
        let after_ok = after < bytes.len() && bytes[after] == b'(';
        if before_ok && after_ok {
            return true;
        }
        idx = pos + "require".len();
    }
    false
}

/// True when the nearest non-whitespace byte before `pos` is a `.`, so the
/// name at `pos` is a member access (`quest.require`, `quest?.require`).
fn follows_member_dot(bytes: &[u8], pos: usize) -> bool {
    bytes[..pos]
        .iter()
        .rev()
        .find(|b| !matches!(b, b' ' | b'\t' | b'\r' | b'\n'))
        .is_some_and(|b| *b == b'.')
}

fn contains_exports_assignment(source: &str) -> bool {
    let bytes = source.as_bytes();
    let mut idx = 0;
    while let Some(found) = source[idx..].find("exports") {
        let pos = idx + found;
        let prev = if pos == 0 { None } else { Some(bytes[pos - 1]) };
        let before_ok = match prev {
            None => true,
            Some(b'.') => false,
            Some(b) => !is_ident_char(b),
        };
        let after = pos + "exports".len();
        if before_ok && exports_member_is_assigned(bytes, after) {
            return true;
        }
        idx = pos + "exports".len();
    }
    false
}

/// Given a byte offset just past a bare `exports` token, decides whether it is
/// a CommonJS assignment target: `exports.<ident> =` or `exports[...] =`. A
/// bare member read (`exports.foo` with no assignment) is not flagged.
fn exports_member_is_assigned(bytes: &[u8], after: usize) -> bool {
    match bytes.get(after).copied() {
        Some(b'.') => {
            let mut i = after + 1;
            while i < bytes.len() && is_ident_char(bytes[i]) {
                i += 1;
            }
            assignment_follows(bytes, i)
        }
        Some(b'[') => {
            let mut depth = 1;
            let mut i = after + 1;
            while i < bytes.len() && depth > 0 {
                match bytes[i] {
                    b'[' => depth += 1,
                    b']' => depth -= 1,
                    _ => {}
                }
                i += 1;
            }
            assignment_follows(bytes, i)
        }
        _ => false,
    }
}

fn assignment_follows(bytes: &[u8], mut i: usize) -> bool {
    while i < bytes.len() && (bytes[i] == b' ' || bytes[i] == b'\t' || bytes[i] == b'\n' || bytes[i] == b'\r') {
        i += 1;
    }
    match (bytes.get(i).copied(), bytes.get(i + 1).copied()) {
        (Some(b'='), Some(b'=')) => false,
        (Some(b'='), _) => true,
        _ => false,
    }
}

fn is_ident_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$'
}

/// Replaces the contents of string literals, template text, regular
/// expression literals and comments with spaces so the CommonJS and import
/// detectors do not match artifacts that appear inside them. A template's
/// `${...}` substitutions are code, and stay.
fn strip_strings_and_comments(source: &str) -> String {
    lex(source).text
}

/// Words after which a value is expected, so a `/` starts a regular
/// expression rather than dividing.
const OPERATOR_WORDS: [&str; 16] = [
    "return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield",
    "await", "extends", "default",
];

/// The code token a `/` follows, which decides whether it starts a regular
/// expression.
#[derive(Clone, Copy, PartialEq)]
enum Prev {
    Start,
    /// A punctuator, with whether it doubled a `+` or `-` (`++`, `--`).
    Punct(u8, bool),
    /// A word, with whether a value is expected after it.
    Word(bool),
    Value,
}

impl Prev {
    fn allows_regex(self) -> bool {
        match self {
            Prev::Start => true,
            Prev::Punct(c, doubled) => !matches!(c, b')' | b']') && !doubled,
            Prev::Word(expects_value) => expects_value,
            Prev::Value => false,
        }
    }
}

fn is_word_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_' || b == b'$' || b >= 0x80
}

fn is_word_part(b: u8) -> bool {
    is_word_start(b) || b.is_ascii_digit()
}

fn blank(out: &mut String, b: u8) {
    out.push(if b == b'\n' { '\n' } else { ' ' });
}

/// Blanks template text from `i` to the closing backtick (consumed) or the
/// next `${` (consumed), recording the text as a literal at its offset.
/// Returns where scanning resumes and whether a substitution opened.
fn template_text(bytes: &[u8], mut i: usize, out: &mut String, literals: &mut Vec<(usize, String)>) -> (usize, bool) {
    let start = out.len();
    let mut literal = String::new();
    while i < bytes.len() {
        match bytes[i] {
            b'\\' if i + 1 < bytes.len() => {
                literal.push(bytes[i] as char);
                literal.push(bytes[i + 1] as char);
                blank(out, bytes[i]);
                blank(out, bytes[i + 1]);
                i += 2;
            }
            b'`' => {
                out.push(' ');
                literals.push((start, literal));
                return (i + 1, false);
            }
            b'$' if bytes.get(i + 1) == Some(&b'{') => {
                out.push_str("  ");
                literals.push((start, literal));
                return (i + 2, true);
            }
            b => {
                literal.push(b as char);
                blank(out, b);
                i += 1;
            }
        }
    }
    literals.push((start, literal));
    (i, false)
}

/// One pass over `source`: comments, string literals, template text and
/// regular expression literals blanked (newlines kept), code kept, and every
/// string literal and template chunk recorded with its offset in the result.
/// Nesting (templates inside substitutions) is tracked on a heap stack.
fn lex(source: &str) -> StrippedWithSpecifiers {
    let bytes = source.as_bytes();
    let mut out = String::with_capacity(source.len());
    let mut literals: Vec<(usize, String)> = Vec::new();
    let mut substitutions: Vec<usize> = Vec::new();
    let mut prev = Prev::Start;
    let mut i = 0;
    while i < bytes.len() {
        let c = bytes[i];
        let next = bytes.get(i + 1).copied();
        match c {
            b'/' if next == Some(b'/') => {
                while i < bytes.len() && bytes[i] != b'\n' {
                    out.push(' ');
                    i += 1;
                }
            }
            b'/' if next == Some(b'*') => {
                out.push_str("  ");
                i += 2;
                while i < bytes.len() && !(bytes[i] == b'*' && bytes.get(i + 1) == Some(&b'/')) {
                    blank(&mut out, bytes[i]);
                    i += 1;
                }
                if i < bytes.len() {
                    out.push_str("  ");
                    i += 2;
                }
            }
            b'"' | b'\'' => {
                let start = out.len();
                let mut literal = String::new();
                out.push(' ');
                i += 1;
                while i < bytes.len() && bytes[i] != c && bytes[i] != b'\n' {
                    if bytes[i] == b'\\' && i + 1 < bytes.len() {
                        literal.push(bytes[i] as char);
                        literal.push(bytes[i + 1] as char);
                        blank(&mut out, bytes[i]);
                        blank(&mut out, bytes[i + 1]);
                        i += 2;
                        continue;
                    }
                    literal.push(bytes[i] as char);
                    blank(&mut out, bytes[i]);
                    i += 1;
                }
                if i < bytes.len() && bytes[i] == c {
                    out.push(' ');
                    i += 1;
                }
                literals.push((start, literal));
                prev = Prev::Value;
            }
            b'`' => {
                out.push(' ');
                let (resume, opened) = template_text(bytes, i + 1, &mut out, &mut literals);
                i = resume;
                if opened {
                    substitutions.push(0);
                    prev = Prev::Start;
                } else {
                    prev = Prev::Value;
                }
            }
            b'}' if substitutions.last() == Some(&0) => {
                substitutions.pop();
                out.push(' ');
                let (resume, opened) = template_text(bytes, i + 1, &mut out, &mut literals);
                i = resume;
                if opened {
                    substitutions.push(0);
                    prev = Prev::Start;
                } else {
                    prev = Prev::Value;
                }
            }
            b'/' if prev.allows_regex() => {
                let mut in_class = false;
                out.push(' ');
                i += 1;
                while i < bytes.len() && bytes[i] != b'\n' {
                    let b = bytes[i];
                    if b == b'\\' && i + 1 < bytes.len() {
                        blank(&mut out, b);
                        blank(&mut out, bytes[i + 1]);
                        i += 2;
                        continue;
                    }
                    out.push(' ');
                    i += 1;
                    if b == b'[' {
                        in_class = true;
                    } else if b == b']' {
                        in_class = false;
                    } else if b == b'/' && !in_class {
                        break;
                    }
                }
                while i < bytes.len() && is_word_part(bytes[i]) {
                    out.push(' ');
                    i += 1;
                }
                prev = Prev::Value;
            }
            b if is_word_start(b) => {
                let after_dot = matches!(prev, Prev::Punct(b'.', _));
                let start = i;
                while i < bytes.len() && is_word_part(bytes[i]) {
                    out.push(bytes[i] as char);
                    i += 1;
                }
                let word = std::str::from_utf8(&bytes[start..i]).unwrap_or("");
                prev = Prev::Word(!after_dot && OPERATOR_WORDS.contains(&word));
            }
            b if b.is_ascii_digit() => {
                while i < bytes.len() && (is_word_part(bytes[i]) || bytes[i] == b'.') {
                    out.push(bytes[i] as char);
                    i += 1;
                }
                prev = Prev::Value;
            }
            b' ' | b'\t' | b'\r' | b'\n' => {
                out.push(c as char);
                i += 1;
            }
            _ => {
                if c == b'{'
                    && let Some(depth) = substitutions.last_mut()
                {
                    *depth += 1;
                } else if c == b'}'
                    && let Some(depth) = substitutions.last_mut()
                {
                    *depth -= 1;
                }
                let doubled = matches!(c, b'+' | b'-') && i > 0 && bytes[i - 1] == c;
                prev = Prev::Punct(c, doubled);
                out.push(c as char);
                i += 1;
            }
        }
    }
    StrippedWithSpecifiers { text: out, specifiers: literals }
}

/// Scans module entry source for static `import`/`export ... from` specifiers
/// and dynamic `import(...)` calls, returning the first specifier found. Every
/// specifier — bare, absolute, URL, and relative — is reported; the runtime
/// rejects all of them at load time.
pub fn first_import_specifier(source: &str) -> Option<String> {
    let stripped = strip_strings_and_comments_keep_specifiers(source);
    for (clean_pos, raw_spec) in &stripped.specifiers {
        if let Some(spec) = import_specifier_at(&stripped.text, *clean_pos, raw_spec) {
            return Some(spec);
        }
    }
    None
}

struct StrippedWithSpecifiers {
    text: String,
    specifiers: Vec<(usize, String)>,
}

/// [`lex`]: the stripped text plus every string literal and template chunk,
/// so the import scanner can recover the specifier text that follows an
/// `import`/`from`/`import(` keyword.
fn strip_strings_and_comments_keep_specifiers(source: &str) -> StrippedWithSpecifiers {
    lex(source)
}

/// Decides whether the string literal at `clean_pos` is an import/export
/// specifier by inspecting the preceding keyword in the comment/string-stripped
/// text.
fn import_specifier_at(text: &str, clean_pos: usize, raw_spec: &str) -> Option<String> {
    let prefix = text[..clean_pos].trim_end();
    if prefix.ends_with("from") && preceded_by_import_or_export(prefix) {
        return Some(unescape_specifier(raw_spec));
    }
    if let Some(before) = prefix.strip_suffix("import") {
        let before = before.trim_end();
        if before.is_empty() || ends_at_statement_boundary(before) {
            return Some(unescape_specifier(raw_spec));
        }
    }
    if prefix.ends_with("import(") || prefix.ends_with("import (") {
        return Some(unescape_specifier(raw_spec));
    }
    None
}

fn preceded_by_import_or_export(prefix: &str) -> bool {
    let head = prefix[..prefix.len() - "from".len()].trim_end();
    head.contains("import") || head.contains("export")
}

fn ends_at_statement_boundary(before: &str) -> bool {
    before
        .chars()
        .last()
        .map(|c| c == ';' || c == '}' || c == '{')
        .unwrap_or(true)
}

fn unescape_specifier(raw: &str) -> String {
    raw.replace("\\\"", "\"").replace("\\'", "'").replace("\\\\", "\\")
}

/// An import discovered in module entry source: the specifier plus whether it
/// came from a dynamic `import(...)` call rather than a static form.
pub struct FoundImport {
    pub specifier: String,
    pub dynamic: bool,
}

/// Scans module entry source and returns every static and dynamic import
/// specifier, in source order.
pub fn all_import_specifiers(source: &str) -> Vec<FoundImport> {
    let stripped = strip_strings_and_comments_keep_specifiers(source);
    let mut found = Vec::new();
    for (clean_pos, raw_spec) in &stripped.specifiers {
        if let Some(dynamic) = import_specifier_kind_at(&stripped.text, *clean_pos) {
            found.push(FoundImport {
                specifier: unescape_specifier(raw_spec),
                dynamic,
            });
        }
    }
    found
}

/// Like [`import_specifier_at`] but reports the import's kind: `Some(true)`
/// for a dynamic `import(...)`, `Some(false)` for a static form, `None` when
/// the literal is not an import specifier at all.
fn import_specifier_kind_at(text: &str, clean_pos: usize) -> Option<bool> {
    let prefix = text[..clean_pos].trim_end();
    if prefix.ends_with("import(") || prefix.ends_with("import (") {
        return Some(true);
    }
    if prefix.ends_with("from") && preceded_by_import_or_export(prefix) {
        return Some(false);
    }
    if let Some(before) = prefix.strip_suffix("import") {
        let before = before.trim_end();
        if before.is_empty() || ends_at_statement_boundary(before) {
            return Some(false);
        }
    }
    None
}

/// Runs the pre-evaluation guardrails common to both script and module mode.
/// CommonJS detection fires in both modes; import handling fires only when a
/// module-format entry declares an import: dynamic imports are always denied,
/// static imports are passed to `approve_import`, which errors unless the
/// specifier names an approved, registered, capability-satisfied library.
pub fn check_entry_source_with(
    mod_name: &str,
    source: &str,
    is_module: bool,
    approve_import: impl Fn(&str) -> Result<(), XriptError>,
) -> Result<(), XriptError> {
    if let Some(artifact) = detect_commonjs(source) {
        return Err(XriptError::CommonJsDetected {
            mod_name: mod_name.to_string(),
            artifact: artifact.to_string(),
        });
    }
    if is_module {
        for import in all_import_specifiers(source) {
            if import.dynamic {
                return Err(XriptError::ImportDenied {
                    mod_name: mod_name.to_string(),
                    specifier: import.specifier,
                });
            }
            approve_import(&import.specifier)?;
        }
    }
    Ok(())
}

/// [`check_entry_source_with`] under the historical deny-all import policy.
pub fn check_entry_source(
    mod_name: &str,
    source: &str,
    is_module: bool,
) -> Result<(), XriptError> {
    check_entry_source_with(mod_name, source, is_module, |specifier| {
        Err(XriptError::ImportDenied {
            mod_name: mod_name.to_string(),
            specifier: specifier.to_string(),
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_require_call() {
        assert_eq!(detect_commonjs("const x = require('fs');"), Some("require()"));
    }

    #[test]
    fn detects_module_exports() {
        assert_eq!(detect_commonjs("module.exports = {};"), Some("module.exports"));
    }

    #[test]
    fn detects_exports_assignment() {
        assert_eq!(detect_commonjs("exports.foo = 1;"), Some("exports.x"));
        assert_eq!(detect_commonjs("exports['foo'] = 1;"), Some("exports.x"));
    }

    #[test]
    fn ignores_require_inside_string() {
        assert_eq!(detect_commonjs("var s = 'please require() this';"), None);
    }

    #[test]
    fn ignores_require_inside_comment() {
        assert_eq!(detect_commonjs("// require('x')\nvar y = 1;"), None);
        assert_eq!(detect_commonjs("/* module.exports */ var y = 1;"), None);
    }

    #[test]
    fn a_quote_inside_a_regex_literal_hides_nothing() {
        assert_eq!(detect_commonjs("var r = /\"/g; module.exports = r;"), Some("module.exports"));
        assert_eq!(detect_commonjs("/'/; exports.x = 1;"), Some("exports.x"));
        assert_eq!(detect_commonjs("if (/[/']/.test(s)) require('fs');"), Some("require()"));
    }

    #[test]
    fn a_template_substitution_is_scanned_as_code() {
        assert_eq!(detect_commonjs("var s = `${require('fs')}`;"), Some("require()"));
        assert_eq!(detect_commonjs("var s = `a${ `b${ { k: module.exports } }` }c`;"), Some("module.exports"));
        assert_eq!(detect_commonjs("var s = `require('fs') ${1} module.exports`;"), None);
    }

    #[test]
    fn division_is_not_a_regex() {
        assert_eq!(detect_commonjs("var a = 4 / 2; var s = '/require(x)/';"), None);
        assert_eq!(detect_commonjs("var a = (b) / 2 / c; var t = \"'\";"), None);
        assert_eq!(detect_commonjs("i++ / 2; var q = '/'; var z = 1 / 2;"), None);
    }

    #[test]
    fn ignores_xript_exports_register() {
        assert_eq!(
            detect_commonjs("xript.exports.register('a', function(){});"),
            None
        );
    }

    #[test]
    fn a_member_call_named_require_is_not_commonjs() {
        assert_eq!(detect_commonjs("quest.require('a');"), None);
        assert_eq!(detect_commonjs("quest?.require('a');"), None);
        assert_eq!(detect_commonjs("quest. require('a');"), None);
        assert_eq!(detect_commonjs("quest\n\t.require('a');"), None);
    }

    #[test]
    fn a_bare_require_call_after_a_statement_is_commonjs() {
        assert_eq!(detect_commonjs("var a = 1;\nrequire('a');"), Some("require()"));
        assert_eq!(detect_commonjs("f(require('a'));"), Some("require()"));
    }

    #[test]
    fn does_not_match_requirement_identifier() {
        assert_eq!(detect_commonjs("const requirement = 1;"), None);
    }

    #[test]
    fn finds_bare_import_specifier() {
        assert_eq!(
            first_import_specifier("import fs from 'fs';").as_deref(),
            Some("fs")
        );
    }

    #[test]
    fn finds_named_import_specifier() {
        assert_eq!(
            first_import_specifier("import { a, b } from \"lodash\";").as_deref(),
            Some("lodash")
        );
    }

    #[test]
    fn finds_relative_import_specifier() {
        assert_eq!(
            first_import_specifier("import x from './util.js';").as_deref(),
            Some("./util.js")
        );
    }

    #[test]
    fn finds_dynamic_import_specifier() {
        assert_eq!(
            first_import_specifier("const m = await import('os');").as_deref(),
            Some("os")
        );
    }

    #[test]
    fn finds_export_from_specifier() {
        assert_eq!(
            first_import_specifier("export { x } from 'mod';").as_deref(),
            Some("mod")
        );
    }

    #[test]
    fn ignores_import_keyword_in_string() {
        assert_eq!(
            first_import_specifier("const s = \"import x from 'y'\";"),
            None
        );
    }

    #[test]
    fn ignores_bare_module_with_no_imports() {
        assert_eq!(
            first_import_specifier("export function go() { return 1; }"),
            None
        );
    }
}
