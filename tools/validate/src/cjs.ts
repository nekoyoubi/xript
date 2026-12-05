export type CommonJsArtifact = "require()" | "module.exports" | "exports.x";

/**
 * The first CommonJS artifact in a mod's entry source, or null, by the rules every runtime
 * applies: string and regular expression literals, template text, and comments blanked first
 * (template substitutions are still read as code), then a `require(` call that is not a
 * member access, any `module.exports`, and an assignment to `exports.<name>` or `exports[...]`.
 */
export function detectCommonJs(source: string): CommonJsArtifact | null {
	const stripped = stripStringsAndComments(source);
	if (containsRequireCall(stripped)) return "require()";
	if (stripped.includes("module.exports")) return "module.exports";
	if (containsExportsAssignment(stripped)) return "exports.x";
	return null;
}

function isIdentChar(char: string | undefined): boolean {
	return char !== undefined && /[A-Za-z0-9_$]/.test(char);
}

function containsRequireCall(source: string): boolean {
	for (let at = source.indexOf("require"); at !== -1; at = source.indexOf("require", at + "require".length)) {
		const beforeOk = at === 0 || (!isIdentChar(source[at - 1]) && !followsMemberDot(source, at));
		let after = at + "require".length;
		while (source[after] === " " || source[after] === "\t") after++;
		if (beforeOk && source[after] === "(") return true;
	}
	return false;
}

function followsMemberDot(source: string, at: number): boolean {
	for (let i = at - 1; i >= 0; i--) {
		const char = source[i];
		if (char === " " || char === "\t" || char === "\r" || char === "\n") continue;
		return char === ".";
	}
	return false;
}

function containsExportsAssignment(source: string): boolean {
	for (let at = source.indexOf("exports"); at !== -1; at = source.indexOf("exports", at + "exports".length)) {
		const prev = at === 0 ? undefined : source[at - 1];
		const beforeOk = prev === undefined || (prev !== "." && !isIdentChar(prev));
		if (beforeOk && exportsMemberIsAssigned(source, at + "exports".length)) return true;
	}
	return false;
}

function exportsMemberIsAssigned(source: string, after: number): boolean {
	if (source[after] === ".") {
		let i = after + 1;
		while (isIdentChar(source[i])) i++;
		return assignmentFollows(source, i);
	}
	if (source[after] === "[") {
		let depth = 1;
		let i = after + 1;
		while (i < source.length && depth > 0) {
			if (source[i] === "[") depth++;
			else if (source[i] === "]") depth--;
			i++;
		}
		return assignmentFollows(source, i);
	}
	return false;
}

function assignmentFollows(source: string, from: number): boolean {
	let i = from;
	while (source[i] === " " || source[i] === "\t" || source[i] === "\n" || source[i] === "\r") i++;
	return source[i] === "=" && source[i + 1] !== "=";
}

/** The words after which a `/` starts a regular expression rather than dividing. */
const REGEX_AFTER_WORDS = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await"]);

/**
 * Whether a `/` after `last`, the last code character (empty at the start), with `word` the
 * identifier or number it ended, starts a regular expression.
 */
function regexAllowed(last: string, word: string): boolean {
	if (last === "") return true;
	if (isIdentChar(last)) return REGEX_AFTER_WORDS.has(word);
	return last !== ")" && last !== "]";
}

/** The index just past the regular expression literal starting at `start`, or -1 when none closes on its line. */
function regexEnd(source: string, start: number): number {
	let inClass = false;
	for (let i = start + 1; i < source.length; i++) {
		const char = source[i];
		if (char === "\n" || char === "\r") return -1;
		if (char === "\\") {
			i++;
			continue;
		}
		if (char === "[") inClass = true;
		else if (char === "]") inClass = false;
		else if (char === "/" && !inClass) {
			i++;
			while (i < source.length && isIdentChar(source[i])) i++;
			return i;
		}
	}
	return -1;
}

/**
 * Blanks the contents of string literals, regular expression literals, template text, and
 * comments with spaces, keeping line breaks. A template's `${...}` substitutions stay code and are
 * scanned as code, nested templates included, on an explicit stack so the depth of the input never
 * reaches the call stack.
 */
function stripStringsAndComments(source: string): string {
	const out: string[] = [];
	const substitutions: number[] = [];
	let inTemplate = false;
	let last = "";
	let word = "";
	let i = 0;
	const blank = (from: number, to: number): void => {
		for (let k = from; k < to; k++) out.push(source[k] === "\n" ? "\n" : " ");
	};
	const value = (): void => {
		last = "a";
		word = "";
	};
	while (i < source.length) {
		const char = source[i];
		if (inTemplate) {
			if (char === "\\" && i + 1 < source.length) {
				blank(i, i + 2);
				i += 2;
			} else if (char === "`") {
				out.push(" ");
				i++;
				inTemplate = false;
				value();
			} else if (char === "$" && source[i + 1] === "{") {
				out.push(" ", " ");
				i += 2;
				substitutions.push(0);
				inTemplate = false;
				last = "{";
				word = "";
			} else {
				blank(i, i + 1);
				i++;
			}
			continue;
		}
		if (substitutions.length > 0 && (char === "{" || char === "}")) {
			const depth = substitutions.pop() as number;
			if (char === "}" && depth === 0) {
				out.push(" ");
				i++;
				inTemplate = true;
				continue;
			}
			substitutions.push(char === "{" ? depth + 1 : depth - 1);
		}
		let end = -1;
		if (char === "/" && source[i + 1] === "/") {
			while (i < source.length && source[i] !== "\n") {
				out.push(" ");
				i++;
			}
		} else if (char === "/" && source[i + 1] === "*") {
			out.push(" ", " ");
			i += 2;
			while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
				out.push(source[i] === "\n" ? "\n" : " ");
				i++;
			}
			if (i < source.length) {
				out.push(" ", " ");
				i += 2;
			}
		} else if (char === "`") {
			out.push(" ");
			i++;
			inTemplate = true;
		} else if (char === '"' || char === "'") {
			out.push(" ");
			i++;
			while (i < source.length && source[i] !== char) {
				if (source[i] === "\\" && i + 1 < source.length) {
					blank(i, i + 2);
					i += 2;
					continue;
				}
				blank(i, i + 1);
				i++;
			}
			if (i < source.length) {
				out.push(" ");
				i++;
			}
			value();
		} else if (char === "/" && regexAllowed(last, word) && (end = regexEnd(source, i)) > 0) {
			blank(i, end);
			i = end;
			value();
		} else {
			const continuesWord = out.length > 0 && isIdentChar(out[out.length - 1]) && word.length > 0;
			out.push(char);
			i++;
			if (isIdentChar(char)) {
				if (!continuesWord) word = "";
				word += char;
				last = char;
			} else if (char !== " " && char !== "\t" && char !== "\n" && char !== "\r") {
				word = "";
				last = char;
			}
		}
	}
	return out.join("");
}

export const COMMONJS_GUIDE_URL = "https://xript.dev/spec/modules/";

export function commonJsMessage(artifact: CommonJsArtifact): string {
	return (
		`CommonJS artifacts detected in mod entry (found: ${artifact}). ` +
		`xript mods must be authored as ES modules (entry.format: "module", top-level export) ` +
		`or as classic scripts using xript.exports.register — never CommonJS. ` +
		`Fix your tsconfig to emit ESM (module: "esnext", moduleResolution: "bundler"/"nodenext") ` +
		`or remove the require()/module.exports usage. See ${COMMONJS_GUIDE_URL}.`
	);
}
