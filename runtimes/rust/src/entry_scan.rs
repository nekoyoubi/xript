//! A light top-level scanner for classic-script mod entries. The engine
//! exposes no AST, so this tokenizes just enough of JavaScript to tell where
//! the top level is: it skips strings, template literals (tracking their
//! substitutions), comments, and regex literals, and it tracks bracket nesting.
//!
//! The algorithm is shared by every runtime and held to
//! `spec/mod-load-tests.json`. It reads bytes: every byte of a multi-byte
//! character counts as an identifier character, except U+00A0 and U+FEFF,
//! which are whitespace, so it agrees with runtimes that read UTF-16.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    Ident,
    Num,
    Str,
    Tmpl,
    Regex,
    Punct,
}

#[derive(Debug, Clone)]
struct Token {
    kind: Kind,
    /// The identifier or punctuator text; empty for literals.
    text: String,
    line: usize,
    /// A line break separates this token from the one before it.
    newline: bool,
    /// Open brackets enclosing the token: `(`, `[`, `{`, and template substitutions.
    depth: usize,
    /// Function bodies enclosing the token.
    function_depth: usize,
    /// On a `)`: the control keyword its group follows (`if`, `for`, ...), otherwise empty.
    owner: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Open {
    Paren,
    Bracket,
    Brace,
    Substitution,
}

struct Frame {
    open: Open,
    is_function: bool,
    owner: String,
}

const CONTROL_HEADS: [&str; 6] = ["if", "while", "for", "switch", "catch", "with"];

/// How deeply a destructuring pattern nests before the scan stops reading it.
const MAX_PATTERN_DEPTH: usize = 64;

/// Words after which a value is expected, so a `/` starts a regex and
/// `function` is an expression.
const OPERATOR_WORDS: [&str; 16] = [
    "return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield",
    "await", "extends", "default",
];

fn is_operator_word(text: &str) -> bool {
    OPERATOR_WORDS.contains(&text)
}

fn is_ident_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_' || b == b'$' || b >= 0x80
}

fn is_ident_part(b: u8) -> bool {
    is_ident_start(b) || b.is_ascii_digit()
}

fn is_punct(token: Option<&Token>, text: &str) -> bool {
    matches!(token, Some(t) if t.kind == Kind::Punct && t.text == text)
}

fn is_word(token: Option<&Token>, text: &str) -> bool {
    matches!(token, Some(t) if t.kind == Kind::Ident && t.text == text)
}

fn regex_allowed(prev: Option<&Token>, before_prev: Option<&Token>) -> bool {
    let Some(prev) = prev else {
        return true;
    };
    match prev.kind {
        Kind::Punct => !matches!(prev.text.as_str(), ")" | "]" | "++" | "--"),
        Kind::Ident => !is_punct(before_prev, ".") && is_operator_word(&prev.text),
        _ => false,
    }
}

/// The length of a whitespace sequence starting at `i`, or 0.
fn whitespace_len(bytes: &[u8], i: usize) -> usize {
    match bytes[i] {
        b' ' | b'\t' | b'\r' | 0x0b | 0x0c => 1,
        0xc2 if bytes.get(i + 1) == Some(&0xa0) => 2,
        0xef if bytes.get(i + 1) == Some(&0xbb) && bytes.get(i + 2) == Some(&0xbf) => 3,
        _ => 0,
    }
}

struct Lexer<'a> {
    bytes: &'a [u8],
    i: usize,
    line: usize,
    tokens: Vec<Token>,
    stack: Vec<Frame>,
    newline: bool,
    function_depth: usize,
}

impl<'a> Lexer<'a> {
    fn at(&self, i: usize) -> u8 {
        self.bytes.get(i).copied().unwrap_or(0)
    }

    fn prev(&self) -> Option<&Token> {
        self.tokens.last()
    }

    fn before_prev(&self) -> Option<&Token> {
        self.tokens.len().checked_sub(2).and_then(|k| self.tokens.get(k))
    }

    fn push(&mut self, kind: Kind, text: &str, line: usize, owner: String) {
        self.tokens.push(Token {
            kind,
            text: text.to_string(),
            line,
            newline: self.newline,
            depth: self.stack.len(),
            function_depth: self.function_depth,
            owner,
        });
        self.newline = false;
    }

    /// Scans template text from `i` up to the closing backtick or the next
    /// substitution.
    fn scan_template(&mut self, start_line: usize) {
        let length = self.bytes.len();
        while self.i < length {
            let b = self.bytes[self.i];
            if b == b'\\' {
                if self.at(self.i + 1) == b'\n' {
                    self.line += 1;
                }
                self.i += 2;
                continue;
            }
            if b == b'`' {
                self.i += 1;
                self.push(Kind::Tmpl, "", start_line, String::new());
                return;
            }
            if b == b'$' && self.at(self.i + 1) == b'{' {
                self.i += 2;
                self.stack.push(Frame { open: Open::Substitution, is_function: false, owner: String::new() });
                return;
            }
            if b == b'\n' {
                self.line += 1;
            }
            self.i += 1;
        }
        self.push(Kind::Tmpl, "", start_line, String::new());
    }

    fn run(mut self) -> Vec<Token> {
        let length = self.bytes.len();
        while self.i < length {
            let b = self.bytes[self.i];
            let next = self.at(self.i + 1);

            if b == b'\n' {
                self.line += 1;
                self.newline = true;
                self.i += 1;
                continue;
            }
            let ws = whitespace_len(self.bytes, self.i);
            if ws > 0 {
                self.i += ws;
                continue;
            }
            if b == b'/' && next == b'/' {
                while self.i < length && self.bytes[self.i] != b'\n' {
                    self.i += 1;
                }
                continue;
            }
            if b == b'/' && next == b'*' {
                self.i += 2;
                while self.i < length && !(self.bytes[self.i] == b'*' && self.at(self.i + 1) == b'/') {
                    if self.bytes[self.i] == b'\n' {
                        self.line += 1;
                        self.newline = true;
                    }
                    self.i += 1;
                }
                self.i += 2;
                continue;
            }
            if b == b'\'' || b == b'"' {
                let start_line = self.line;
                self.i += 1;
                while self.i < length && self.bytes[self.i] != b && self.bytes[self.i] != b'\n' {
                    if self.bytes[self.i] == b'\\' {
                        if self.at(self.i + 1) == b'\n' {
                            self.line += 1;
                        }
                        self.i += 2;
                        continue;
                    }
                    self.i += 1;
                }
                if self.i < length && self.bytes[self.i] == b {
                    self.i += 1;
                }
                self.push(Kind::Str, "", start_line, String::new());
                continue;
            }
            if b == b'`' {
                self.i += 1;
                let line = self.line;
                self.scan_template(line);
                continue;
            }
            if is_ident_start(b) {
                let start = self.i;
                while self.i < length && is_ident_part(self.bytes[self.i]) {
                    self.i += 1;
                }
                let text = String::from_utf8_lossy(&self.bytes[start..self.i]).into_owned();
                let line = self.line;
                self.push(Kind::Ident, &text, line, String::new());
                continue;
            }
            if b.is_ascii_digit() || (b == b'.' && next.is_ascii_digit()) {
                while self.i < length && (is_ident_part(self.bytes[self.i]) || self.bytes[self.i] == b'.') {
                    self.i += 1;
                }
                let line = self.line;
                self.push(Kind::Num, "", line, String::new());
                continue;
            }
            if b == b'/' && regex_allowed(self.prev(), self.before_prev()) {
                let start_line = self.line;
                let mut in_class = false;
                self.i += 1;
                while self.i < length {
                    let c = self.bytes[self.i];
                    if c == b'\n' {
                        break;
                    }
                    if c == b'\\' {
                        self.i += 2;
                        continue;
                    }
                    if c == b'[' {
                        in_class = true;
                    } else if c == b']' {
                        in_class = false;
                    } else if c == b'/' && !in_class {
                        self.i += 1;
                        break;
                    }
                    self.i += 1;
                }
                while self.i < length && is_ident_part(self.bytes[self.i]) {
                    self.i += 1;
                }
                self.push(Kind::Regex, "", start_line, String::new());
                continue;
            }

            let line = self.line;
            match b {
                b'(' => {
                    let mut owner = String::new();
                    if let Some(p) = self.prev()
                        && p.kind == Kind::Ident
                        && !is_punct(self.before_prev(), ".")
                    {
                        if CONTROL_HEADS.contains(&p.text.as_str()) {
                            owner = p.text.clone();
                        } else if p.text == "await" && is_word(self.before_prev(), "for") {
                            owner = "for".to_string();
                        }
                    }
                    self.push(Kind::Punct, "(", line, String::new());
                    self.stack.push(Frame { open: Open::Paren, is_function: false, owner });
                    self.i += 1;
                }
                b'[' => {
                    self.push(Kind::Punct, "[", line, String::new());
                    self.stack.push(Frame { open: Open::Bracket, is_function: false, owner: String::new() });
                    self.i += 1;
                }
                b'{' => {
                    let prev = self.prev();
                    let is_function = is_punct(prev, "=>")
                        || matches!(prev, Some(p) if p.kind == Kind::Punct && p.text == ")" && p.owner.is_empty())
                        || is_word(prev, "static");
                    self.push(Kind::Punct, "{", line, String::new());
                    self.stack.push(Frame { open: Open::Brace, is_function, owner: String::new() });
                    if is_function {
                        self.function_depth += 1;
                    }
                    self.i += 1;
                }
                b')' | b']' => {
                    let open = if b == b')' { Open::Paren } else { Open::Bracket };
                    let mut owner = String::new();
                    if self.stack.last().map(|f| f.open == open).unwrap_or(false) {
                        owner = self.stack.pop().map(|f| f.owner).unwrap_or_default();
                    }
                    self.push(Kind::Punct, if b == b')' { ")" } else { "]" }, line, owner);
                    self.i += 1;
                }
                b'}' => {
                    let top = self.stack.last().map(|f| f.open);
                    if top == Some(Open::Substitution) {
                        self.stack.pop();
                        self.i += 1;
                        self.scan_template(line);
                        continue;
                    }
                    if top == Some(Open::Brace)
                        && let Some(frame) = self.stack.pop()
                        && frame.is_function
                    {
                        self.function_depth -= 1;
                    }
                    self.push(Kind::Punct, "}", line, String::new());
                    self.i += 1;
                }
                b'=' if next == b'>' => {
                    self.push(Kind::Punct, "=>", line, String::new());
                    self.i += 2;
                }
                b'+' if next == b'+' => {
                    self.push(Kind::Punct, "++", line, String::new());
                    self.i += 2;
                }
                b'-' if next == b'-' => {
                    self.push(Kind::Punct, "--", line, String::new());
                    self.i += 2;
                }
                _ => {
                    let text = (b as char).to_string();
                    self.push(Kind::Punct, &text, line, String::new());
                    self.i += 1;
                }
            }
        }
        self.tokens
    }
}

fn tokenize(source: &str) -> Vec<Token> {
    Lexer {
        bytes: source.as_bytes(),
        i: 0,
        line: 1,
        tokens: Vec::new(),
        stack: Vec::new(),
        newline: false,
        function_depth: 0,
    }
    .run()
}

/// Whether a `function` keyword at the top level begins a declaration, judged
/// by the token before it: a statement boundary, or a value the keyword can
/// only follow by automatic semicolon insertion. After an operator, an
/// operator word, or a control head it is an expression or a nested body.
fn starts_declaration(prev: Option<&Token>, before_prev: Option<&Token>) -> bool {
    let Some(prev) = prev else {
        return true;
    };
    match prev.kind {
        Kind::Punct => {
            if prev.text == ")" {
                return prev.owner.is_empty();
            }
            matches!(prev.text.as_str(), ";" | "}" | "]" | "++" | "--")
        }
        Kind::Ident => is_punct(before_prev, ".") || !is_operator_word(&prev.text),
        _ => true,
    }
}

/// A top-level function declared more than once, with the 1-based line of
/// each declaration.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DuplicateDeclaration {
    pub name: String,
    pub lines: Vec<usize>,
}

/// Every top-level function a classic script declares more than once, in order
/// of first declaration. A declaration nested in a function or a block is not
/// top-level.
pub(crate) fn duplicate_declarations(source: &str) -> Vec<DuplicateDeclaration> {
    let tokens = tokenize(source);
    let get = |k: isize| -> Option<&Token> { if k < 0 { None } else { tokens.get(k as usize) } };
    let mut order: Vec<String> = Vec::new();
    let mut lines: std::collections::HashMap<String, Vec<usize>> = std::collections::HashMap::new();
    for (k, token) in tokens.iter().enumerate() {
        if token.kind != Kind::Ident || token.text != "function" || token.depth != 0 {
            continue;
        }
        let k = k as isize;
        let mut before = k - 1;
        if is_word(get(before), "async") && !is_punct(get(before - 1), ".") {
            before -= 1;
        }
        if !starts_declaration(get(before), get(before - 1)) {
            continue;
        }
        let mut at = k + 1;
        if is_punct(get(at), "*") {
            at += 1;
        }
        let Some(name) = get(at) else {
            continue;
        };
        if name.kind != Kind::Ident {
            continue;
        }
        match lines.get_mut(&name.text) {
            Some(seen) => seen.push(name.line),
            None => {
                order.push(name.text.clone());
                lines.insert(name.text.clone(), vec![name.line]);
            }
        }
    }
    order
        .into_iter()
        .filter_map(|name| {
            let at = lines.remove(&name)?;
            (at.len() > 1).then_some(DuplicateDeclaration { name, lines: at })
        })
        .collect()
}

/// True when a token can end an expression, so what follows it is an
/// operator, not an operand.
fn ends_value(token: Option<&Token>, before: Option<&Token>) -> bool {
    let Some(token) = token else {
        return false;
    };
    match token.kind {
        Kind::Ident => is_punct(before, ".") || !is_operator_word(&token.text),
        Kind::Punct => matches!(token.text.as_str(), ")" | "]" | "}" | "++" | "--"),
        _ => true,
    }
}

fn is_open(token: &Token) -> bool {
    token.kind == Kind::Punct && matches!(token.text.as_str(), "(" | "[" | "{")
}

fn is_close(token: &Token) -> bool {
    token.kind == Kind::Punct && matches!(token.text.as_str(), ")" | "]" | "}")
}

/// True when a token after a line break cannot continue the expression before it.
fn starts_statement(token: &Token) -> bool {
    match token.kind {
        Kind::Ident => !matches!(token.text.as_str(), "in" | "of" | "instanceof"),
        Kind::Num | Kind::Str => true,
        Kind::Punct => matches!(token.text.as_str(), "{" | "++" | "--" | "!" | "~"),
        _ => false,
    }
}

/// The analyses over one script's tokens, indexed the way the other runtimes
/// index theirs: past either end is no token.
struct Tokens<'a>(&'a [Token]);

impl Tokens<'_> {
    fn get(&self, k: isize) -> Option<&Token> {
        if k < 0 { None } else { self.0.get(k as usize) }
    }

    fn len(&self) -> isize {
        self.0.len() as isize
    }

    /// Skips an initializer or default value, stopping at a `,` or `;` at its
    /// own nesting level, at a closing bracket it did not open, or at a line
    /// break automatic semicolon insertion ends it at.
    fn skip_expression(&self, mut k: isize, stop_at_break: bool) -> isize {
        let mut local = 0usize;
        while k < self.len() {
            let token = self.get(k).expect("an index below the length");
            if local == 0 {
                if stop_at_break && token.newline && ends_value(self.get(k - 1), self.get(k - 2)) && starts_statement(token) {
                    return k;
                }
                if is_punct(Some(token), ",") || is_punct(Some(token), ";") {
                    return k;
                }
            }
            if is_open(token) {
                local += 1;
            } else if is_close(token) {
                if local == 0 {
                    return k;
                }
                local -= 1;
            }
            k += 1;
        }
        k
    }

    fn skip_bracketed(&self, mut k: isize) -> isize {
        let mut local = 0isize;
        while k < self.len() {
            let token = self.get(k).expect("an index below the length");
            if is_open(token) {
                local += 1;
            } else if is_close(token) {
                local -= 1;
                if local == 0 {
                    return k + 1;
                }
            }
            k += 1;
        }
        k
    }

    fn skip_spread(&self, mut k: isize) -> isize {
        while is_punct(self.get(k), ".") {
            k += 1;
        }
        k
    }

    /// Reads one binding target, an identifier or a destructuring pattern,
    /// collecting its names. A pattern nested deeper than
    /// [`MAX_PATTERN_DEPTH`] is not read, so mod source cannot exhaust the
    /// host's stack here; the engine reports whatever is wrong with it.
    fn binding_target(&self, k: isize, names: &mut Vec<String>, depth: usize) -> isize {
        let Some(token) = self.get(k) else {
            return k;
        };
        if token.kind == Kind::Ident {
            names.push(token.text.clone());
            return k + 1;
        }
        if depth >= MAX_PATTERN_DEPTH {
            return k;
        }
        if is_punct(Some(token), "[") {
            return self.array_pattern(k + 1, names, depth + 1);
        }
        if is_punct(Some(token), "{") {
            return self.object_pattern(k + 1, names, depth + 1);
        }
        k
    }

    /// A pattern element's target, or past whatever stands there when it is none.
    fn element(&self, k: isize, names: &mut Vec<String>, depth: usize) -> isize {
        let after = self.binding_target(k, names, depth);
        if after == k { self.skip_expression(k, false).max(k + 1) } else { after }
    }

    fn array_pattern(&self, mut k: isize, names: &mut Vec<String>, depth: usize) -> isize {
        while k < self.len() {
            if is_punct(self.get(k), "]") {
                return k + 1;
            }
            if is_punct(self.get(k), ",") {
                k += 1;
                continue;
            }
            k = self.skip_spread(k);
            k = self.element(k, names, depth);
            if is_punct(self.get(k), "=") {
                k = self.skip_expression(k + 1, false);
            }
        }
        k
    }

    fn object_pattern(&self, mut k: isize, names: &mut Vec<String>, depth: usize) -> isize {
        while k < self.len() {
            let token = self.get(k).expect("an index below the length");
            if is_punct(Some(token), "}") {
                return k + 1;
            }
            if is_punct(Some(token), ",") {
                k += 1;
                continue;
            }
            if is_punct(Some(token), ".") {
                k = self.skip_spread(k);
                k = self.element(k, names, depth);
            } else {
                let mut key: Option<String> = None;
                if token.kind == Kind::Ident {
                    key = Some(token.text.clone());
                    k += 1;
                } else if token.kind == Kind::Str || token.kind == Kind::Num {
                    k += 1;
                } else if is_punct(Some(token), "[") {
                    k = self.skip_bracketed(k);
                } else {
                    k = self.skip_expression(k, false).max(k + 1);
                    continue;
                }
                if is_punct(self.get(k), ":") {
                    k = self.element(k + 1, names, depth);
                } else if let Some(key) = key {
                    names.push(key);
                }
            }
            if is_punct(self.get(k), "=") {
                k = self.skip_expression(k + 1, false);
            }
        }
        k
    }
}

/// The names a top-level `var` assigns: every declarator outside any function
/// body, block or not, that carries an initializer or heads a `for`-`in`/`of`
/// loop. A declarator with neither assigns nothing.
pub(crate) fn top_level_var_assignments(source: &str) -> Vec<String> {
    let tokens = tokenize(source);
    let tokens = Tokens(&tokens);
    let mut assigned: Vec<String> = Vec::new();
    for k in 0..tokens.len() {
        let token = tokens.get(k).expect("an index below the length");
        if token.kind != Kind::Ident || token.text != "var" || token.function_depth != 0 {
            continue;
        }
        if is_punct(tokens.get(k - 1), ".") || is_punct(tokens.get(k + 1), ":") {
            continue;
        }
        let mut at = k + 1;
        while at < tokens.len() {
            let mut names = Vec::new();
            let after = tokens.binding_target(at, &mut names, 0);
            if after == at {
                break;
            }
            at = after;
            let mut assigns = false;
            if is_punct(tokens.get(at), "=") {
                assigns = true;
                at = tokens.skip_expression(at + 1, true);
            } else if is_word(tokens.get(at), "in") || is_word(tokens.get(at), "of") {
                assigns = true;
            }
            if assigns {
                for name in names {
                    if !assigned.contains(&name) {
                        assigned.push(name);
                    }
                }
            }
            if !is_punct(tokens.get(at), ",") {
                break;
            }
            at += 1;
        }
    }
    assigned
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dup(source: &str) -> Vec<(String, Vec<usize>)> {
        duplicate_declarations(source).into_iter().map(|d| (d.name, d.lines)).collect()
    }

    #[test]
    fn reports_a_top_level_duplicate_with_its_lines() {
        assert_eq!(dup("function pick() {}\nfunction pick() {}"), vec![("pick".to_string(), vec![1, 2])]);
    }

    #[test]
    fn orders_by_first_declaration() {
        let found = dup("function b() {}\nfunction a() {}\nfunction b() {}\nfunction a() {}");
        assert_eq!(found, vec![("b".to_string(), vec![1, 3]), ("a".to_string(), vec![2, 4])]);
    }

    #[test]
    fn reads_a_minified_line() {
        assert_eq!(
            dup("function a(){return 1}function b(){return a()}var c=b();function a(){return 2}"),
            vec![("a".to_string(), vec![1, 1])]
        );
    }

    #[test]
    fn ignores_nested_declarations_and_expressions() {
        assert!(dup("function outer() { function pick() {} function pick() {} }\nfunction pick() {}").is_empty());
        assert!(dup("if (true) { function pick() {} }\nfunction pick() {}").is_empty());
        assert!(dup("var f = function pick() {};\n(function pick() {})();\nvar g = !function pick() {};\nfunction pick() {}").is_empty());
    }

    #[test]
    fn skips_literals_and_comments() {
        let source = "var s = 'function pick() {}';\n// function pick() {}\n/* function pick() {} */\nvar t = `function pick() {} ${ '}' + `function pick() {}` } x`;\nvar r = /[}/]function pick/;\nfunction pick() {}";
        assert!(dup(source).is_empty());
    }

    #[test]
    fn tells_division_from_regex() {
        assert_eq!(
            dup("var a = 4 / 2\nfunction pick() {}\nvar b = a / 2 / 1; function pick() {}"),
            vec![("pick".to_string(), vec![2, 3])]
        );
        assert!(dup("if (true) {}\n/function pick\\(\\)/.test('x');\nfunction pick() {}").is_empty());
    }

    #[test]
    fn counts_async_and_generator_declarations() {
        assert_eq!(dup("async function run() {}\nfunction* run() {}"), vec![("run".to_string(), vec![1, 2])]);
    }

    #[test]
    fn treats_a_non_breaking_space_as_whitespace() {
        assert_eq!(dup("\u{a0}function pick() {}\u{feff}function pick() {}"), vec![("pick".to_string(), vec![1, 1])]);
    }

    #[test]
    fn reads_nested_patterns_up_to_the_depth_cap_and_no_further() {
        assert_eq!(super::top_level_var_assignments("var [{ a: [b] }] = x;"), vec!["b".to_string()]);
        let deep = format!("var {}x{} = 0;", "[".repeat(200_000), "]".repeat(200_000));
        assert!(super::top_level_var_assignments(&deep).is_empty());
    }
}
