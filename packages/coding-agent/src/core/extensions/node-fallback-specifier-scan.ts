/** Low-allocation scan that rewrites native child_process/module specifier strings without a Babel AST. */

export const EXTENSION_NODE_FALLBACK_CHILD_PROCESS_MODULE = "pi-internal-extension-node-fallback-child-process";
export const EXTENSION_NODE_FALLBACK_MODULE_MODULE = "pi-internal-extension-node-fallback-module";

type TokenKind = "ident" | "string" | "number" | "punct" | "regex" | "eof";

interface Token {
	kind: TokenKind;
	start: number;
	end: number;
	value: string;
	controlClose?: boolean;
}

interface Scope {
	names: Set<string>;
	withScope: boolean;
}

const KEYWORDS_ALLOWING_REGEX = new Set([
	"return",
	"throw",
	"case",
	"else",
	"do",
	"in",
	"of",
	"typeof",
	"void",
	"delete",
	"new",
	"await",
	"yield",
	"instanceof",
	"default",
	"extends",
]);

function specifierReplacement(value: string): string | undefined {
	if (value === "child_process" || value === "node:child_process") return EXTENSION_NODE_FALLBACK_CHILD_PROCESS_MODULE;
	if (value === "module" || value === "node:module") return EXTENSION_NODE_FALLBACK_MODULE_MODULE;
	return undefined;
}

function isIdentStart(code: number): boolean {
	return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 36 || code === 95 || code > 127;
}

function isIdentPart(code: number): boolean {
	return isIdentStart(code) || (code >= 48 && code <= 57);
}

function decodeEscape(source: string, index: number): { value: string; next: number } {
	const code = source.charCodeAt(index);
	if (code === 120) {
		const hex = source.slice(index + 1, index + 3);
		if (/^[0-9a-fA-F]{2}$/.test(hex))
			return { value: String.fromCharCode(Number.parseInt(hex, 16)), next: index + 3 };
		return { value: "x", next: index + 1 };
	}
	if (code === 117) {
		if (source[index + 1] === "{") {
			const end = source.indexOf("}", index + 2);
			if (end !== -1) {
				const hex = source.slice(index + 2, end);
				if (/^[0-9a-fA-F]+$/.test(hex))
					return { value: String.fromCodePoint(Number.parseInt(hex, 16)), next: end + 1 };
			}
		}
		const hex = source.slice(index + 1, index + 5);
		if (/^[0-9a-fA-F]{4}$/.test(hex))
			return { value: String.fromCharCode(Number.parseInt(hex, 16)), next: index + 5 };
		return { value: "u", next: index + 1 };
	}
	if (code === 110) return { value: "\n", next: index + 1 };
	if (code === 114) return { value: "\r", next: index + 1 };
	if (code === 116) return { value: "\t", next: index + 1 };
	if (code === 98) return { value: "\b", next: index + 1 };
	if (code === 102) return { value: "\f", next: index + 1 };
	if (code === 118) return { value: "\v", next: index + 1 };
	if (code === 48) {
		const next = source.charCodeAt(index + 1);
		if (next >= 48 && next <= 57) return { value: "0", next: index + 1 };
		return { value: "\0", next: index + 1 };
	}
	if (code === 13) {
		if (source.charCodeAt(index + 1) === 10) return { value: "", next: index + 2 };
		return { value: "", next: index + 1 };
	}
	if (code === 10 || code === 0x2028 || code === 0x2029) return { value: "", next: index + 1 };
	return { value: source[index] ?? "", next: index + 1 };
}

function readString(source: string, start: number): { end: number; value: string } {
	const quote = source[start];
	let index = start + 1;
	let value = "";
	while (index < source.length) {
		const char = source[index];
		if (char === quote) return { end: index + 1, value };
		if (char === "\\") {
			const decoded = decodeEscape(source, index + 1);
			value += decoded.value;
			index = decoded.next;
			continue;
		}
		if (char === "\n" || char === "\r") return { end: index, value };
		value += char;
		index++;
	}
	return { end: source.length, value };
}

function skipLineComment(source: string, index: number): number {
	index += 2;
	return skipToLineEnd(source, index);
}

function skipToLineEnd(source: string, index: number): number {
	while (index < source.length && source[index] !== "\n" && source[index] !== "\r") index++;
	return index;
}

function skipBlockComment(source: string, index: number): number {
	index += 2;
	while (index < source.length - 1) {
		if (source[index] === "*" && source[index + 1] === "/") return index + 2;
		index++;
	}
	return source.length;
}

function skipRegex(source: string, index: number): number {
	index++;
	let inClass = false;
	while (index < source.length) {
		const char = source[index];
		if (char === "\\") {
			index += 2;
			continue;
		}
		if (char === "[") inClass = true;
		else if (char === "]") inClass = false;
		else if (char === "/" && !inClass) {
			index++;
			while (index < source.length && isIdentPart(source.charCodeAt(index))) index++;
			return index;
		} else if (char === "\n" || char === "\r") return index;
		index++;
	}
	return index;
}

function regexAllowed(prev: Token | undefined): boolean {
	if (prev === undefined) return true;
	if (prev.kind === "regex") return false;
	if (prev.kind === "number" || prev.kind === "string") return false;
	if (prev.kind === "ident") return KEYWORDS_ALLOWING_REGEX.has(prev.value);
	if (prev.value === ")") return prev.controlClose === true;
	if (prev.value === "]" || prev.value === "}") return false;
	if (prev.value === "++" || prev.value === "--") return false;
	return true;
}

/** Tokenize JavaScript source, emitting code tokens inside template expressions. */
function tokenize(source: string): Token[] {
	const tokens: Token[] = [];
	let index = 0;
	if (source.startsWith("#!")) {
		while (index < source.length && source[index] !== "\n") index++;
	}

	const push = (kind: TokenKind, start: number, end: number, value: string) => {
		tokens.push({ kind, start, end, value });
	};

	const lexCode = (stopAtTemplateExprEnd: boolean): void => {
		let braceDepth = 0;
		const controlParens: boolean[] = [];
		let atLineStart = true;
		while (index < source.length) {
			const char = source[index];
			if (char === " " || char === "\t" || char === "\f" || char === "\v") {
				index++;
				continue;
			}
			if (char === "\n" || char === "\r") {
				atLineStart = true;
				index++;
				continue;
			}
			if (char === "/" && source[index + 1] === "/") {
				index = skipLineComment(source, index);
				continue;
			}
			if (char === "/" && source[index + 1] === "*") {
				index = skipBlockComment(source, index);
				continue;
			}
			if (char === "<" && source.startsWith("<!--", index)) {
				index = skipToLineEnd(source, index + 4);
				continue;
			}
			if (atLineStart && source.startsWith("-->", index)) {
				index = skipToLineEnd(source, index + 3);
				continue;
			}
			atLineStart = false;
			if (stopAtTemplateExprEnd && char === "}" && braceDepth === 0) return;
			if (char === "'" || char === '"') {
				const start = index;
				const str = readString(source, index);
				index = str.end;
				push("string", start, str.end, str.value);
				continue;
			}
			if (char === "`") {
				lexTemplate();
				continue;
			}
			if (char === "/" && regexAllowed(tokens[tokens.length - 1])) {
				const start = index;
				index = skipRegex(source, index);
				push("regex", start, index, source.slice(start, index));
				continue;
			}
			if (isIdentStart(source.charCodeAt(index))) {
				const start = index;
				index++;
				while (index < source.length && isIdentPart(source.charCodeAt(index))) index++;
				push("ident", start, index, source.slice(start, index));
				continue;
			}
			if ((char >= "0" && char <= "9") || (char === "." && source[index + 1] >= "0" && source[index + 1] <= "9")) {
				const start = index;
				index++;
				while (index < source.length && /[0-9a-fA-FxXoObBn._]/.test(source[index] ?? "")) index++;
				push("number", start, index, source.slice(start, index));
				continue;
			}
			const two = source.slice(index, index + 2);
			const three = source.slice(index, index + 3);
			if (
				three === "===" ||
				three === "!==" ||
				three === ">>>" ||
				three === "**=" ||
				three === "&&=" ||
				three === "||=" ||
				three === "??=" ||
				three === "..."
			) {
				push("punct", index, index + 3, three);
				index += 3;
				continue;
			}
			if (
				two === "=>" ||
				two === "==" ||
				two === "!=" ||
				two === "<=" ||
				two === ">=" ||
				two === "&&" ||
				two === "||" ||
				two === "??" ||
				two === "?." ||
				two === "++" ||
				two === "--" ||
				two === "+=" ||
				two === "-=" ||
				two === "*=" ||
				two === "/=" ||
				two === "%=" ||
				two === "**" ||
				two === "<<" ||
				two === ">>" ||
				two === "&=" ||
				two === "|=" ||
				two === "^="
			) {
				push("punct", index, index + 2, two);
				index += 2;
				continue;
			}
			if (char === "(") {
				const prev = tokens[tokens.length - 1];
				controlParens.push(
					prev?.kind === "ident" &&
						(prev.value === "if" ||
							prev.value === "while" ||
							prev.value === "for" ||
							prev.value === "with" ||
							prev.value === "switch"),
				);
			}
			if (char === ")") {
				const control = controlParens.pop() === true;
				push("punct", index, index + 1, char);
				if (control) tokens[tokens.length - 1].controlClose = true;
				index++;
				continue;
			}
			if (char === "{") braceDepth++;
			if (char === "}") braceDepth = Math.max(0, braceDepth - 1);
			push("punct", index, index + 1, char);
			index++;
		}
	};

	const lexTemplate = (): void => {
		index++; // opening `
		while (index < source.length) {
			const char = source[index];
			if (char === "\\") {
				index += 2;
				continue;
			}
			if (char === "`") {
				index++;
				push("string", index, index, "");
				return;
			}
			if (char === "$" && source[index + 1] === "{") {
				index += 2;
				lexCode(true);
				if (source[index] === "}") index++;
				continue;
			}
			index++;
		}
	};

	lexCode(false);
	tokens.push({ kind: "eof", start: source.length, end: source.length, value: "" });
	return tokens;
}

function isShadowed(scopes: Scope[], name: string): boolean {
	for (let index = scopes.length - 1; index >= 0; index--) {
		const scope = scopes[index];
		if (scope.withScope || scope.names.has(name)) return true;
	}
	return false;
}

function bind(scopes: Scope[], name: string): void {
	if (name === "require" || name === "jitiImport") scopes[scopes.length - 1]?.names.add(name);
}

function bindFunctionName(scopes: Scope[], name: string): void {
	bind(scopes, name);
}

/** Collect binding names from a parameter or declaration pattern starting at tokens[index]. */
function collectPatternNames(tokens: Token[], index: number, names: string[]): number {
	const token = tokens[index];
	if (!token || token.kind === "eof") return index;
	if (token.kind === "ident") {
		names.push(token.value);
		return index + 1;
	}
	if (token.value === "...") return collectPatternNames(tokens, index + 1, names);
	if (token.value === "[" || token.value === "{") {
		const close = token.value === "[" ? "]" : "}";
		index++;
		while (tokens[index] && tokens[index].kind !== "eof" && tokens[index].value !== close) {
			if (tokens[index].value === "," || tokens[index].value === ":") {
				index++;
				continue;
			}
			if (tokens[index].kind === "ident" && tokens[index + 1]?.value === ":") {
				index += 2;
				index = collectPatternNames(tokens, index, names);
				continue;
			}
			index = collectPatternNames(tokens, index, names);
		}
		return tokens[index]?.value === close ? index + 1 : index;
	}
	return index + 1;
}

function skipDefault(tokens: Token[], index: number): number {
	if (tokens[index]?.value !== "=") return index;
	index++;
	let depth = 0;
	while (tokens[index] && tokens[index].kind !== "eof") {
		const value = tokens[index].value;
		if (value === "(" || value === "[" || value === "{") depth++;
		else if (value === ")" || value === "]" || value === "}") {
			if (depth === 0) break;
			depth--;
		} else if (depth === 0 && (value === "," || value === ")" || value === "]" || value === "}")) break;
		index++;
	}
	return index;
}

function parseParams(tokens: Token[], index: number, names: string[]): number {
	if (tokens[index]?.value !== "(") return index;
	index++;
	while (tokens[index] && tokens[index].kind !== "eof" && tokens[index].value !== ")") {
		if (tokens[index].value === ",") {
			index++;
			continue;
		}
		index = collectPatternNames(tokens, index, names);
		index = skipDefault(tokens, index);
	}
	return tokens[index]?.value === ")" ? index + 1 : index;
}

/**
 * Find specifier string ranges that the previous Babel visitor rewrote:
 * import/export sources, import(), and unbound require/jitiImport calls with a string literal.
 */
export function scanNativeModuleSpecifierRanges(
	source: string,
): Array<{ start: number; end: number; replacement: string }> {
	const tokens = tokenize(source);
	const ranges: Array<{ start: number; end: number; replacement: string }> = [];
	const scopes: Scope[] = [{ names: new Set(), withScope: false }];
	const functionScopes: number[] = [];
	const blockBraces: boolean[] = [];
	let pendingParams: string[] | undefined;
	let index = 0;

	const matchingParen = (openIndex: number): number => {
		let depth = 0;
		for (let cursor = openIndex; cursor < tokens.length; cursor++) {
			if (tokens[cursor]?.value === "(") depth++;
			else if (tokens[cursor]?.value === ")") {
				depth--;
				if (depth === 0) return cursor;
			}
		}
		return -1;
	};

	const isMethodParamList = (openIndex: number): boolean => {
		const close = matchingParen(openIndex);
		return close !== -1 && tokens[close + 1]?.value === "{";
	};

	const current = () => tokens[index] ?? tokens[tokens.length - 1];
	const prev = () => tokens[index - 1];

	const rewriteString = (token: Token | undefined) => {
		if (!token || token.kind !== "string") return;
		const replacement = specifierReplacement(token.value);
		if (replacement !== undefined) ranges.push({ start: token.start, end: token.end, replacement });
	};

	const wrappedCallee = (): string | undefined => {
		// tokens[index] is '(' of a call. Look backward through wrapping parentheses.
		let cursor = index - 1;
		let wraps = 0;
		while (cursor >= 0 && tokens[cursor]?.value === ")") {
			wraps++;
			cursor--;
		}
		if (wraps === 0) return undefined;
		const ident = tokens[cursor];
		if (!ident || ident.kind !== "ident") return undefined;
		for (let n = 0; n < wraps; n++) {
			cursor--;
			if (tokens[cursor]?.value !== "(") return undefined;
		}
		return ident.value;
	};

	while (current().kind !== "eof") {
		const token = current();

		if (token.value === "{") {
			const before = prev();
			const blockBrace =
				before === undefined ||
				before.value === ")" ||
				before.value === "=>" ||
				before.value === "{" ||
				before.value === "}" ||
				before.value === ";" ||
				before.value === "else" ||
				before.value === "do" ||
				before.value === "try" ||
				before.value === "finally" ||
				before.value === "static" ||
				(before.kind === "ident" && tokens[index - 2]?.value === "class");
			blockBraces.push(blockBrace);
			if (blockBrace) scopes.push({ names: new Set(), withScope: false });
			index++;
			continue;
		}
		if (token.value === "}") {
			const blockBrace = blockBraces.pop() === true;
			if (blockBrace && scopes.length > 1) scopes.pop();
			if (blockBrace && functionScopes.length > 0 && scopes.length === functionScopes[functionScopes.length - 1]) {
				functionScopes.pop();
				if (scopes.length > 1) scopes.pop();
			}
			index++;
			continue;
		}

		if (token.kind === "ident" && token.value === "with" && tokens[index + 1]?.value === "(") {
			scopes.push({ names: new Set(), withScope: true });
			index++;
			continue;
		}

		if (token.kind === "ident" && token.value === "import") {
			index++;
			if (current().value === "(") {
				index++;
				rewriteString(current());
				continue;
			}
			if (current().kind === "string") {
				rewriteString(current());
				index++;
				continue;
			}
			const imported: string[] = [];
			while (current().kind !== "eof" && current().value !== ";" && current().value !== "from") {
				if (current().kind === "ident" && current().value !== "as" && current().value !== "from") {
					if (tokens[index - 1]?.value === "as" || tokens[index - 1]?.kind !== "ident")
						imported.push(current().value);
					else if (tokens[index - 1]?.value === ",") imported.push(current().value);
					else if (tokens[index - 1]?.value === "{") imported.push(current().value);
					else if (tokens[index - 1]?.value === "*") {
						// import * as ns
					} else if (imported.length === 0) imported.push(current().value);
				}
				if (current().kind === "string") break;
				index++;
			}
			if (current().value === "from") {
				index++;
				rewriteString(current());
				if (current().kind === "string") index++;
			}
			for (const name of imported) bind(scopes, name);
			continue;
		}

		if (token.kind === "ident" && token.value === "export") {
			index++;
			while (current().kind !== "eof" && current().value !== ";" && current().value !== "from") {
				if (current().value === "{") {
					index++;
					while (current().kind !== "eof" && current().value !== "}") index++;
					if (current().value === "}") index++;
					continue;
				}
				if (current().kind === "string") break;
				if (
					current().kind === "ident" &&
					(current().value === "default" ||
						current().value === "async" ||
						current().value === "function" ||
						current().value === "class" ||
						current().value === "const" ||
						current().value === "let" ||
						current().value === "var")
				)
					break;
				index++;
			}
			if (current().value === "from") {
				index++;
				rewriteString(current());
				if (current().kind === "string") index++;
			}
			continue;
		}

		if (token.kind === "ident" && (token.value === "function" || token.value === "class")) {
			const kind = token.value;
			index++;
			if (current().value === "*") index++;
			if (current().kind === "ident") {
				bindFunctionName(scopes, current().value);
				index++;
			}
			if (kind === "function" && current().value === "(") {
				const params: string[] = [];
				parseParams(tokens, index, params);
				pendingParams = params;
			}
			continue;
		}

		if (
			token.kind === "ident" &&
			tokens[index + 1]?.value === "(" &&
			isMethodParamList(index + 1) &&
			token.value !== "if" &&
			token.value !== "while" &&
			token.value !== "for" &&
			token.value !== "with" &&
			token.value !== "switch" &&
			token.value !== "catch" &&
			token.value !== "function"
		) {
			const params: string[] = [];
			parseParams(tokens, index + 1, params);
			pendingParams = params;
			index++;
			continue;
		}

		if (token.kind === "ident" && (token.value === "const" || token.value === "let" || token.value === "var")) {
			index++;
			while (current().kind !== "eof") {
				const names: string[] = [];
				index = collectPatternNames(tokens, index, names);
				for (const name of names) bind(scopes, name);
				if (current().value === "=") {
					index++;
					// Leave the initializer for the main loop so require()/import() inside it are rewritten.
					break;
				}
				if (current().value === ",") {
					index++;
					continue;
				}
				break;
			}
			continue;
		}

		if (token.kind === "ident" && token.value === "catch") {
			index++;
			if (current().value === "(") {
				const names: string[] = [];
				parseParams(tokens, index, names);
				pendingParams = names;
			}
			continue;
		}

		if (token.kind === "ident" && token.value === "=>") {
			index++;
			continue;
		}

		// Arrow params: ident =>   or   (...) =>
		if (token.kind === "ident" && tokens[index + 1]?.value === "=>") {
			scopes.push({ names: new Set(), withScope: false });
			bind(scopes, token.value);
			index++;
			continue;
		}
		if (token.value === "(") {
			let cursor = index;
			let depth = 0;
			do {
				if (tokens[cursor]?.value === "(") depth++;
				else if (tokens[cursor]?.value === ")") depth--;
				cursor++;
			} while (tokens[cursor] && depth > 0);
			if (tokens[cursor]?.value === "=>") {
				const params: string[] = [];
				parseParams(tokens, index, params);
				scopes.push({ names: new Set(), withScope: false });
				for (const name of params) bind(scopes, name);
			}
		}

		if (token.value === "(" && pendingParams) {
			scopes.push({ names: new Set(), withScope: false });
			functionScopes.push(scopes.length);
			for (const name of pendingParams) bind(scopes, name);
			pendingParams = undefined;
			index++;
			continue;
		}

		if (token.value === "(") {
			if (isMethodParamList(index)) {
				index++;
				continue;
			}
			const callee = prev()?.kind === "ident" ? prev()?.value : prev()?.value === ")" ? wrappedCallee() : undefined;
			const beforeCallee = (() => {
				if (prev()?.kind === "ident") return tokens[index - 2];
				if (prev()?.value === ")") {
					let cursor = index - 1;
					while (cursor >= 0 && tokens[cursor]?.value === ")") cursor--;
					if (tokens[cursor]?.kind === "ident") return tokens[cursor - 1];
				}
				return prev();
			})();
			if (
				(callee === "require" || callee === "jitiImport") &&
				beforeCallee?.value !== "." &&
				beforeCallee?.value !== "?." &&
				beforeCallee?.value !== "new" &&
				!isShadowed(scopes, callee)
			) {
				rewriteString(tokens[index + 1]);
			}
			index++;
			continue;
		}

		index++;
	}

	return ranges;
}

/** Rewrite native module source by replacing matched specifier literals and leaving every other byte unchanged. */
export function rewriteNativeModuleSpecifiers(source: string): string {
	const ranges = scanNativeModuleSpecifierRanges(source);
	if (ranges.length === 0) return source;
	let start = 0;
	const parts: string[] = [];
	for (const range of ranges) {
		parts.push(source.slice(start, range.start), `"${range.replacement}"`);
		start = range.end;
	}
	return parts.join("") + source.slice(start);
}
