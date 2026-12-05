/**
 * A light top-level scanner for classic-script mod entries. The engines expose no AST, so
 * this tokenizes just enough of JavaScript to tell where the top level is: it skips strings,
 * template literals (tracking their substitutions), comments, and regex literals, and it
 * tracks bracket nesting and which braces open a function body.
 *
 * The algorithm is shared by every runtime and held to `spec/mod-load-tests.json`, so a
 * change here is a change to all four implementations.
 */

type TokenKind = "ident" | "num" | "str" | "tmpl" | "regex" | "punct";

interface Token {
	kind: TokenKind;
	/** The identifier or punctuator text; empty for literals. */
	text: string;
	line: number;
	/** A line break separates this token from the one before it. */
	newline: boolean;
	/** Open brackets enclosing the token: `(`, `[`, `{`, and template substitutions. */
	depth: number;
	/** Function bodies enclosing the token. */
	functionDepth: number;
	/** On a `)`: the control keyword its group follows (`if`, `for`, ...), otherwise empty. */
	owner: string;
}

interface Frame {
	open: "(" | "[" | "{" | "${";
	isFunction: boolean;
	owner: string;
}

const CONTROL_HEADS = new Set(["if", "while", "for", "switch", "catch", "with"]);

/** Words after which a value is expected, so a `/` starts a regex and `function` is an expression. */
const OPERATOR_WORDS = new Set([
	"return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw",
	"case", "do", "else", "yield", "await", "extends", "default",
]);

function isIdentStart(code: number): boolean {
	return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36 || code >= 128;
}

function isIdentPart(code: number): boolean {
	return isIdentStart(code) || (code >= 48 && code <= 57);
}

function isDigit(code: number): boolean {
	return code >= 48 && code <= 57;
}

function isPunct(token: Token | undefined, text: string): boolean {
	return token !== undefined && token.kind === "punct" && token.text === text;
}

function isWord(token: Token | undefined, text: string): boolean {
	return token !== undefined && token.kind === "ident" && token.text === text;
}

/** True when a token can end an expression, so what follows it is an operator, not an operand. */
function endsValue(token: Token | undefined, before: Token | undefined): boolean {
	if (token === undefined) return false;
	switch (token.kind) {
		case "ident":
			return isPunct(before, ".") || !OPERATOR_WORDS.has(token.text);
		case "punct":
			return token.text === ")" || token.text === "]" || token.text === "}" || token.text === "++" || token.text === "--";
		default:
			return true;
	}
}

function regexAllowed(prev: Token | undefined, beforePrev: Token | undefined): boolean {
	if (prev === undefined) return true;
	if (prev.kind === "punct") return prev.text !== ")" && prev.text !== "]" && prev.text !== "++" && prev.text !== "--";
	if (prev.kind === "ident") return !isPunct(beforePrev, ".") && OPERATOR_WORDS.has(prev.text);
	return false;
}

/** Splits a classic script into the tokens the top-level analyses read. */
export function tokenize(source: string): Token[] {
	const tokens: Token[] = [];
	const stack: Frame[] = [];
	const length = source.length;
	let i = 0;
	let line = 1;
	let newline = false;
	let functionDepth = 0;

	const prev = (): Token | undefined => tokens[tokens.length - 1];
	const beforePrev = (): Token | undefined => tokens[tokens.length - 2];

	function push(kind: TokenKind, text: string, startLine: number, owner = ""): void {
		tokens.push({ kind, text, line: startLine, newline, depth: stack.length, functionDepth, owner });
		newline = false;
	}

	/** Scans template text from `i` up to the closing backtick or the next substitution. */
	function scanTemplate(startLine: number): void {
		while (i < length) {
			const code = source.charCodeAt(i);
			if (code === 92) {
				if (source.charCodeAt(i + 1) === 10) line++;
				i += 2;
				continue;
			}
			if (code === 96) {
				i++;
				push("tmpl", "", startLine);
				return;
			}
			if (code === 36 && source.charCodeAt(i + 1) === 123) {
				i += 2;
				stack.push({ open: "${", isFunction: false, owner: "" });
				return;
			}
			if (code === 10) line++;
			i++;
		}
		push("tmpl", "", startLine);
	}

	while (i < length) {
		const code = source.charCodeAt(i);
		const next = source.charCodeAt(i + 1);

		if (code === 10) {
			line++;
			newline = true;
			i++;
			continue;
		}
		if (code === 32 || code === 9 || code === 13 || code === 11 || code === 12 || code === 0xa0 || code === 0xfeff) {
			i++;
			continue;
		}
		if (code === 47 && next === 47) {
			while (i < length && source.charCodeAt(i) !== 10) i++;
			continue;
		}
		if (code === 47 && next === 42) {
			i += 2;
			while (i < length && !(source.charCodeAt(i) === 42 && source.charCodeAt(i + 1) === 47)) {
				if (source.charCodeAt(i) === 10) {
					line++;
					newline = true;
				}
				i++;
			}
			i += 2;
			continue;
		}
		if (code === 39 || code === 34) {
			const startLine = line;
			i++;
			while (i < length && source.charCodeAt(i) !== code && source.charCodeAt(i) !== 10) {
				if (source.charCodeAt(i) === 92) {
					if (source.charCodeAt(i + 1) === 10) line++;
					i += 2;
					continue;
				}
				i++;
			}
			if (source.charCodeAt(i) === code) i++;
			push("str", "", startLine);
			continue;
		}
		if (code === 96) {
			i++;
			scanTemplate(line);
			continue;
		}
		if (isIdentStart(code)) {
			const start = i;
			while (i < length && isIdentPart(source.charCodeAt(i))) i++;
			push("ident", source.slice(start, i), line);
			continue;
		}
		if (isDigit(code) || (code === 46 && isDigit(next))) {
			while (i < length && (isIdentPart(source.charCodeAt(i)) || source.charCodeAt(i) === 46)) i++;
			push("num", "", line);
			continue;
		}
		if (code === 47 && regexAllowed(prev(), beforePrev())) {
			const startLine = line;
			let inClass = false;
			i++;
			while (i < length) {
				const c = source.charCodeAt(i);
				if (c === 10) break;
				if (c === 92) {
					i += 2;
					continue;
				}
				if (c === 91) inClass = true;
				else if (c === 93) inClass = false;
				else if (c === 47 && !inClass) {
					i++;
					break;
				}
				i++;
			}
			while (i < length && isIdentPart(source.charCodeAt(i))) i++;
			push("regex", "", startLine);
			continue;
		}

		if (code === 40) {
			const p = prev();
			let owner = "";
			if (p !== undefined && p.kind === "ident" && !isPunct(beforePrev(), ".")) {
				if (CONTROL_HEADS.has(p.text)) owner = p.text;
				else if (p.text === "await" && isWord(beforePrev(), "for")) owner = "for";
			}
			push("punct", "(", line);
			stack.push({ open: "(", isFunction: false, owner });
			i++;
			continue;
		}
		if (code === 91) {
			push("punct", "[", line);
			stack.push({ open: "[", isFunction: false, owner: "" });
			i++;
			continue;
		}
		if (code === 123) {
			const p = prev();
			const isFunction =
				isPunct(p, "=>") || (isPunct(p, ")") && p!.owner === "") || isWord(p, "static");
			push("punct", "{", line);
			stack.push({ open: "{", isFunction, owner: "" });
			if (isFunction) functionDepth++;
			i++;
			continue;
		}
		if (code === 41 || code === 93) {
			const open = code === 41 ? "(" : "[";
			let owner = "";
			if (stack.length > 0 && stack[stack.length - 1].open === open) owner = stack.pop()!.owner;
			push("punct", code === 41 ? ")" : "]", line, owner);
			i++;
			continue;
		}
		if (code === 125) {
			const top = stack[stack.length - 1];
			if (top !== undefined && top.open === "${") {
				stack.pop();
				i++;
				scanTemplate(line);
				continue;
			}
			if (top !== undefined && top.open === "{") {
				stack.pop();
				if (top.isFunction) functionDepth--;
			}
			push("punct", "}", line);
			i++;
			continue;
		}
		if (code === 61 && next === 62) {
			push("punct", "=>", line);
			i += 2;
			continue;
		}
		if ((code === 43 && next === 43) || (code === 45 && next === 45)) {
			push("punct", code === 43 ? "++" : "--", line);
			i += 2;
			continue;
		}
		push("punct", source[i], line);
		i++;
	}

	return tokens;
}

/** A top-level function declared more than once, with the line of each declaration. */
export interface DuplicateDeclaration {
	name: string;
	lines: number[];
}

/**
 * Whether a `function` keyword at the top level begins a declaration, judged by the token
 * before it: a statement boundary, or a value the keyword can only follow by automatic
 * semicolon insertion. After an operator, an operator word, or a control head it is an
 * expression or a nested body.
 */
function startsDeclaration(prev: Token | undefined, beforePrev: Token | undefined): boolean {
	if (prev === undefined) return true;
	if (prev.kind === "punct") {
		if (prev.text === ")") return prev.owner === "";
		return prev.text === ";" || prev.text === "}" || prev.text === "]" || prev.text === "++" || prev.text === "--";
	}
	if (prev.kind === "ident") return isPunct(beforePrev, ".") || !OPERATOR_WORDS.has(prev.text);
	return true;
}

/**
 * Every top-level function declared more than once in a classic script, in order of first
 * declaration. A declaration nested in a function or a block is not top-level.
 */
export function duplicateDeclarations(tokens: Token[]): DuplicateDeclaration[] {
	const lines = new Map<string, number[]>();
	for (let k = 0; k < tokens.length; k++) {
		const token = tokens[k];
		if (token.kind !== "ident" || token.text !== "function" || token.depth !== 0) continue;
		let before = k - 1;
		if (isWord(tokens[before], "async") && !isPunct(tokens[before - 1], ".")) before--;
		if (!startsDeclaration(tokens[before], tokens[before - 1])) continue;
		let at = k + 1;
		if (isPunct(tokens[at], "*")) at++;
		const name = tokens[at];
		if (name === undefined || name.kind !== "ident") continue;
		const seen = lines.get(name.text);
		if (seen) seen.push(name.line);
		else lines.set(name.text, [name.line]);
	}
	const duplicates: DuplicateDeclaration[] = [];
	for (const [name, at] of lines) {
		if (at.length > 1) duplicates.push({ name, lines: at });
	}
	return duplicates;
}

function isOpen(token: Token): boolean {
	return token.kind === "punct" && (token.text === "(" || token.text === "[" || token.text === "{");
}

function isClose(token: Token): boolean {
	return token.kind === "punct" && (token.text === ")" || token.text === "]" || token.text === "}");
}

/** True when a token after a line break cannot continue the expression before it. */
function startsStatement(token: Token): boolean {
	if (token.kind === "ident") return token.text !== "in" && token.text !== "of" && token.text !== "instanceof";
	if (token.kind === "num" || token.kind === "str") return true;
	return token.kind === "punct" && (token.text === "{" || token.text === "++" || token.text === "--" || token.text === "!" || token.text === "~");
}

/**
 * Skips an initializer or default value, stopping at a `,` or `;` at its own nesting level,
 * at a closing bracket it did not open, or at a line break automatic semicolon insertion
 * ends it at.
 */
function skipExpression(tokens: Token[], k: number, stopAtBreak: boolean): number {
	let local = 0;
	for (; k < tokens.length; k++) {
		const token = tokens[k];
		if (local === 0) {
			if (stopAtBreak && token.newline && endsValue(tokens[k - 1], tokens[k - 2]) && startsStatement(token)) return k;
			if (isPunct(token, ",") || isPunct(token, ";")) return k;
		}
		if (isOpen(token)) local++;
		else if (isClose(token)) {
			if (local === 0) return k;
			local--;
		}
	}
	return k;
}

function skipBracketed(tokens: Token[], k: number): number {
	let local = 0;
	for (; k < tokens.length; k++) {
		if (isOpen(tokens[k])) local++;
		else if (isClose(tokens[k])) {
			local--;
			if (local === 0) return k + 1;
		}
	}
	return k;
}

function skipSpread(tokens: Token[], k: number): number {
	while (isPunct(tokens[k], ".")) k++;
	return k;
}

/**
 * How deeply destructuring patterns nest before the scan stops reading them. Each level is a
 * call, so past this depth a target scans as no target at all, nothing is refused, and the
 * engine reports whatever syntax error the source holds when the entry runs.
 */
export const MAX_PATTERN_DEPTH = 256;

/** Reads one binding target, an identifier or a destructuring pattern, collecting its names. */
function bindingTarget(tokens: Token[], k: number, names: string[], depth = 0): number {
	const token = tokens[k];
	if (token === undefined) return k;
	if (token.kind === "ident") {
		names.push(token.text);
		return k + 1;
	}
	if (depth >= MAX_PATTERN_DEPTH) return k;
	if (isPunct(token, "[")) return arrayPattern(tokens, k + 1, names, depth + 1);
	if (isPunct(token, "{")) return objectPattern(tokens, k + 1, names, depth + 1);
	return k;
}

function arrayPattern(tokens: Token[], k: number, names: string[], depth: number): number {
	while (k < tokens.length) {
		if (isPunct(tokens[k], "]")) return k + 1;
		if (isPunct(tokens[k], ",")) {
			k++;
			continue;
		}
		k = skipSpread(tokens, k);
		const after = bindingTarget(tokens, k, names, depth);
		k = after === k ? Math.max(skipExpression(tokens, k, false), k + 1) : after;
		if (isPunct(tokens[k], "=")) k = skipExpression(tokens, k + 1, false);
	}
	return k;
}

function objectPattern(tokens: Token[], k: number, names: string[], depth: number): number {
	while (k < tokens.length) {
		const token = tokens[k];
		if (isPunct(token, "}")) return k + 1;
		if (isPunct(token, ",")) {
			k++;
			continue;
		}
		if (isPunct(token, ".")) {
			k = skipSpread(tokens, k);
			const after = bindingTarget(tokens, k, names, depth);
			k = after === k ? Math.max(skipExpression(tokens, k, false), k + 1) : after;
		} else {
			let key: string | null = null;
			if (token.kind === "ident") {
				key = token.text;
				k++;
			} else if (token.kind === "str" || token.kind === "num") {
				k++;
			} else if (isPunct(token, "[")) {
				k = skipBracketed(tokens, k);
			} else {
				k = Math.max(skipExpression(tokens, k, false), k + 1);
				continue;
			}
			if (isPunct(tokens[k], ":")) {
				k++;
				const after = bindingTarget(tokens, k, names, depth);
				k = after === k ? Math.max(skipExpression(tokens, k, false), k + 1) : after;
			} else if (key !== null) {
				names.push(key);
			}
		}
		if (isPunct(tokens[k], "=")) k = skipExpression(tokens, k + 1, false);
	}
	return k;
}

/**
 * The names a top-level `var` assigns: every declarator outside any function body, block or
 * not, that carries an initializer or heads a `for`-`in`/`of` loop. A declarator with neither
 * assigns nothing.
 */
export function topLevelVarAssignments(tokens: Token[]): string[] {
	const assigned: string[] = [];
	for (let k = 0; k < tokens.length; k++) {
		const token = tokens[k];
		if (token.kind !== "ident" || token.text !== "var" || token.functionDepth !== 0) continue;
		if (isPunct(tokens[k - 1], ".") || isPunct(tokens[k + 1], ":")) continue;
		let at = k + 1;
		while (at < tokens.length) {
			const names: string[] = [];
			const after = bindingTarget(tokens, at, names);
			if (after === at) break;
			at = after;
			let assigns = false;
			if (isPunct(tokens[at], "=")) {
				assigns = true;
				at = skipExpression(tokens, at + 1, true);
			} else if (isWord(tokens[at], "in") || isWord(tokens[at], "of")) {
				assigns = true;
			}
			if (assigns) {
				for (const name of names) if (!assigned.includes(name)) assigned.push(name);
			}
			if (!isPunct(tokens[at], ",")) break;
			at++;
		}
	}
	return assigned;
}
