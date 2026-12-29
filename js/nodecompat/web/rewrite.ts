// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// What a program's code is changed to where the engine cannot be told who
// answers for its imports, its global object or its time: ES modules as
// generator functions (esm.ts, modulewrap.ts) and the scripts of node:vm
// (script.ts). Parsed with the acorn that Node ships; lines stay where they
// were.

import type { Import, Request, Rewritten } from "./cache.ts";

/** acorn's parse. */
export type Parse = (source: string, options: object) => any;

const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);

/** Every node of a tree; `inFunction` tells whether one is inside a function. */
export function walk(node: any, visit: (n: any, inFunction: boolean) => void, inFunction = false): void {
	visit(node, inFunction);
	const inner = inFunction || FUNCTIONS.has(node.type);
	for (const key in node) {
		const v = node[key];
		if (Array.isArray(v)) {
			for (const x of v) if (x && typeof x.type === "string") walk(x, visit, inner);
		} else if (v && typeof v.type === "string") walk(v, visit, inner);
	}
}

/** The names a declaration's pattern binds. */
export function bound(pattern: any, out: string[]): string[] {
	if (!pattern) return out;
	if (pattern.type === "Identifier") out.push(pattern.name);
	else if (pattern.type === "ObjectPattern") for (const p of pattern.properties) bound(p.type === "RestElement" ? p.argument : p.value, out);
	else if (pattern.type === "ArrayPattern") for (const e of pattern.elements) bound(e, out);
	else if (pattern.type === "RestElement") bound(pattern.argument, out);
	else if (pattern.type === "AssignmentPattern") bound(pattern.left, out);
	return out;
}

export type Edit = [start: number, end: number, text: string];
/** Apply edits that do not overlap, keeping the lines where they were. */
export function splice(source: string, edits: Edit[]): string {
	edits.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
	let out = "", at = 0;
	for (const [start, end, text] of edits) {
		out += source.slice(at, start) + text + "\n".repeat(source.slice(start, end).split("\n").length - 1);
		at = end;
	}
	return out + source.slice(at);
}

export const nameOf = (n: any): string => (n.type === "Identifier" ? n.name : n.value);

/** What V8 says for what acorn found. */
const SAID: [RegExp, string][] = [
	[/^Export '(.*)' is not defined$/, "Export '$1' is not defined in module"],
	[/^Duplicate export '(.*)'$/, "Duplicate export of '$1'"],
	[/^(Assigning to rvalue|Parenthesized pattern)$/, "Invalid left-hand side in assignment"],
	[/^Binding rvalue$/, "Invalid destructuring assignment target"],
	[/^(Binding|Assigning to) (eval|arguments) in strict mode$/, "Unexpected eval or arguments in strict mode"],
	[/^'return' outside of function$/, "Illegal return statement"],
	[/^Deleting local variable in strict mode$/, "Delete of an unqualified identifier in strict mode."],
	[/^(Cannot use keyword 'await' outside an async function|Cannot use 'await' in class static initialization block)$/, "await is only valid in async functions and the top level bodies of modules"],
	[/^'with' in strict mode$/, "Strict mode code may not include a with statement"],
	[/^'import' and 'export' may only appear at the top level$/, "Cannot use import statement outside a module"],
	[/^(Unterminated string constant|Invalid Unicode escape|Unexpected character .*)$/, "Invalid or unexpected token"],
	[/^Unterminated regular expression$/, "Invalid regular expression: missing /"],
	[/^The keyword '(.*)' is reserved$/, "Unexpected reserved word"],
];
export function engineMessage(text: string, e: any): string {
	const said = String(e.message).replace(/ \(\d+:\d+\)$/, "");
	if (said === "Unexpected token") {
		const at = text.slice(e.pos ?? e.raisedAt);
		const word = /^(?:[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*)/u.exec(at)?.[0];
		if (!at) return "Unexpected end of input";
		if (/^["']/.test(at)) return "Unexpected string";
		if (/^\.?\d/.test(at)) return "Unexpected number";
		if (/^`/.test(at)) return "Unexpected template string";
		if (word) return /^(let|static|implements|interface|package|private|protected|public|yield)$/.test(word) ? "Unexpected strict mode reserved word"
			: /^(await|enum)$/.test(word) ? "Unexpected reserved word" : KEYWORD.test(word) ? `Unexpected token '${word}'` : `Unexpected identifier '${word}'`;
		return `Unexpected token '${/^(?:=>|[=!]==?|\.{3}|&&=?|\|\|=?|\?\?=?|\?\.|\*\*=?|\+\+|--|<<=?|>>>?=?|[-+*/%&|^<>]=|.)/su.exec(at)![0]}'`;
	}
	for (const [from, to] of SAID) if (from.test(said)) return said.replace(from, to);
	return said;
}
const KEYWORD = /^(break|case|catch|class|const|continue|debugger|default|delete|do|else|export|extends|false|finally|for|function|if|import|in|instanceof|new|null|return|super|switch|this|throw|true|try|typeof|var|void|while|with)$/;

/** Where in a source an error is, as Node shows it above the error's stack. `column` from 0. */
export function arrow(name: string, text: string, line: number, column: number, length = 1, called = line): string {
	const source = text.split(/\r\n|[\n\r]/, line)[line - 1] ?? "";
	return `${name}:${called}\n${source}\n${source.slice(0, column).replace(/[^\t]/g, " ")}${"^".repeat(Math.max(1, Math.min(length, source.length - column)))}\n`;
}

/** How long what is wrong is: a word or a sign. */
export const lengthAt = (text: string, at: number): number => /^(?:[$\w]+|["'`].*?["'`]|.|$)/su.exec(text.slice(at, at + 200))?.[0].length || 1;

/** Where the error of a module's syntax is. */
export interface SyntaxPlace { line: number; column: number; length: number }

/** `import source x from`, which acorn does not know: without the word, and where they were. */
function withoutPhase(text: string): [string, Set<number>] {
	const at = new Set<number>();
	const out = text.replace(/\bimport(\s+)source(\s+[$\w]+\s+from\s*["'])/g, (_, a: string, b: string, i: number) => (at.add(i), `import${a}      ${b}`))
		.replace(/\bimport(\s*\.\s*)source(?=\s*\()/g, (_, a: string, i: number) => (at.add(i), `import${" ".repeat(a.length + 6)}`));
	return [out, at];
}

/** The first top-level await of a module, for one that does not end. */
export function firstAwait(text: string, parse: Parse): { line: number; column: number } | undefined {
	let at: any;
	walk(parse(text.startsWith("#!") ? `//${text.slice(2)}` : text, { ecmaVersion: "latest", sourceType: "module", locations: true }), (n, inFunction) => {
		if (!inFunction && (n.type === "AwaitExpression" || (n.type === "ForOfStatement" && n.await)) && !(at?.start < n.start)) at = n;
	});
	return at?.loc.start;
}
/** Module code has no `arguments`, but the function that it becomes. */
function withoutArguments(n: any, edits: Edit[]): void {
	if (n.type === "Identifier") return void (n.name === "arguments" && edits.push([n.start, n.end, "__kw_arguments"]));
	if (n.type === "FunctionDeclaration" || n.type === "FunctionExpression") return;
	if (n.type === "Property" && n.shorthand && n.value.name === "arguments") return void edits.push([n.start, n.end, "arguments:__kw_arguments"]);
	for (const key in n) {
		if ((key === "property" || key === "key") && !n.computed) continue;
		const v = n[key];
		for (const x of Array.isArray(v) ? v : [v]) if (x && typeof x.type === "string") withoutArguments(x, edits);
	}
}
/** The code that eval() gets by its own name may have import() in it. */
function evalOfImport(n: any, edits: Edit[]): void {
	const [code] = n.arguments;
	if (n.type !== "CallExpression" || n.callee.type !== "Identifier" || n.callee.name !== "eval" || !code || code.type === "SpreadElement") return;
	edits.push([code.start, code.start, "__kw_import.code("], [code.end, code.end, ")"]);
}

/** A module's source as the body of its factory function, and what it imports and re-exports. `evals`: import() in eval() too, for which __kw_import has a function. */
export function rewrite(url: string, text: string, parse: Parse, evals = false): Rewritten {
	const imports: Import[] = [];
	const indirect: Rewritten["indirect"] = [];
	const stars: Rewritten["stars"] = [];
	const requests: Request[] = [];
	const known = new Map<string, number>();
	let async = false;
	if (text.startsWith("#!")) text = "//" + text.slice(2);
	let tree: any, sources = new Set<number>();
	const options = { ecmaVersion: "latest", sourceType: "module" };
	try {
		try {
			tree = parse(text, options);
		} catch (e) {
			const [without, at] = withoutPhase(text);
			if (!at.size) throw e;
			tree = parse(without, options);
			[text, sources] = [without, at];
		}
	} catch (e: any) {
		if (!e?.loc) throw e;
		const error = new SyntaxError(engineMessage(text, e));
		syntaxErrors.set(error, { line: e.loc.line, column: e.loc.column, length: lengthAt(text, e.pos) });
		throw error;
	}
	/** The number of a request, of which there is one for all of the same. */
	const request = (n: any): number => {
		const attributes = (n.attributes ?? []).map((a: any): [string, string] => [nameOf(a.key), a.value.value]), source = sources.has(n.start);
		const key = JSON.stringify([n.source.value, [...attributes].sort(), source]);
		let i = known.get(key);
		if (i === undefined) {
			known.set(key, (i = requests.length));
			requests.push({ specifier: n.source.value, attributes, source });
		}
		return i;
	};
	const edits: Edit[] = [];
	let exported: [string, string][] = [];
	const locals = new Map<string, Rewritten["indirect"][number][1]>(), statements = new Set<number>();
	let setName = "";
	for (const n of tree.body) {
		if (n.type === "ImportDeclaration") {
			const names = n.specifiers.map((s: any): Import["names"][number] => {
				const imported = s.type === "ImportDefaultSpecifier" ? "default" : s.type === "ImportNamespaceSpecifier" ? "*" : nameOf(s.imported);
				locals.set(s.local.name, [n.source.value, imported, request(n), s.start]);
				return [s.local.name, imported, s.start];
			});
			const type = n.attributes?.find((a: any) => nameOf(a.key) === "type")?.value.value;
			imports.push({ specifier: n.source.value, type, names, request: request(n) });
			edits.push([n.start, n.end, text.slice(n.start, n.end).includes("\n") ? ";" : ";".padEnd(n.end - n.start)]);
		} else if (n.type === "ExportAllDeclaration") {
			if (n.exported) indirect.push([nameOf(n.exported), [n.source.value, "*", request(n), n.start]]);
			else stars.push([n.source.value, request(n)]);
			edits.push([n.start, n.end, ";"]);
		} else if (n.type === "ExportNamedDeclaration") {
			const d = n.declaration;
			if (d) {
				const names = d.type === "VariableDeclaration" ? d.declarations.reduce((out: string[], x: any) => bound(x.id, out), []) : [d.id.name];
				for (const name of names) exported.push([name, name]);
				edits.push([n.start, n.start + "export".length, "      "]);
			} else if (n.source) {
				const i = request(n);
				for (const s of n.specifiers) indirect.push([nameOf(s.exported), [n.source.value, nameOf(s.local), i, s.start]]);
				edits.push([n.start, n.end, ";"]);
			} else {
				for (const s of n.specifiers) exported.push([nameOf(s.exported), nameOf(s.local)]);
				edits.push([n.start, n.end, ";"]);
			}
		} else if (n.type === "ExportDefaultDeclaration") {
			const d = n.declaration;
			if ((d.type === "FunctionDeclaration" || d.type === "ClassDeclaration") && d.id) {
				exported.push(["default", d.id.name]);
				edits.push([n.start, d.start, ""]);
			} else if (d.type === "FunctionDeclaration") {
				// Kept a declaration, so that it is hoisted: it gets a name, then "default" as its own.
				exported.push(["default", "__kw_default"]);
				const paren = text.indexOf("(", d.start);
				edits.push([n.start, d.start, ""], [paren, paren, " __kw_default"]);
				setName = 'Object.defineProperty(__kw_default,"name",{value:"default",configurable:true});';
			} else {
				exported.push(["default", "__kw_default"]);
				edits.push([n.start, d.start, ";const{default:__kw_default}={default:("], [d.end, n.end, ")};"]);
			}
		}
	}
	// What is imported and exported again is the other module's.
	exported = exported.filter(([name, local]) => {
		const from = locals.get(local);
		if (from && !requests[from[2]]!.source) indirect.push([name, from]);
		return !from || requests[from[2]]!.source;
	});
	if (/\barguments\b/.test(text)) withoutArguments(tree, edits);
	evals &&= /\beval\s*\(/.test(text) && mayImport(text);
	walk(tree, (n, inFunction) => {
		if (evals && n.type === "CallExpression") evalOfImport(n, edits);
		if (n.type === "ImportExpression") edits.push([n.start, n.start + "import".length, sources.has(n.start) ? "__kw_import.source" : "__kw_import"]);
		else if (n.type === "MetaProperty" && n.meta.name === "import") edits.push([n.start, n.end, "__kw_meta()"]);
		// An imported function is called without an object, as `with` would give it one.
		else if (n.type === "Program" || n.type === "BlockStatement" || n.type === "StaticBlock") for (const s of n.body) statements.add(s.start);
		else if (n.type === "SwitchCase") for (const s of n.consequent) statements.add(s.start);
		else if (n.type === "CallExpression" || n.type === "TaggedTemplateExpression") {
			const f = n.callee ?? n.tag;
			if (f.type === "Identifier" && locals.has(f.name)) edits.push([f.start, f.end, `${statements.has(f.start) ? ";" : ""}(0,${f.name})`]);
		}
		if (!inFunction && (n.type === "AwaitExpression" || (n.type === "ForOfStatement" && n.await) || (n.type === "VariableDeclaration" && n.kind === "await using"))) async = true;
	});

	const getters = exported.map(([name, local]) => `[${JSON.stringify(name)},()=>${local}]`).join(",");
	const head = `${async ? "async " : ""}function*(){"use strict";${setName}if(__kw_export([${getters}]))yield;`;
	// The parentheses make V8 compile the module's body at once instead of skimming it and parsing it again.
	const before = `with(__kw_scope){return (${head}`;
	return { imports, indirect, stars, requests, async, exports: exported.map(([name]) => name), lead: before.length, body: `${before}${splice(text, edits)}\n})}\n//# sourceURL=${url}` };
}
/** Where they are. */
export const syntaxErrors = new WeakMap<object, SyntaxPlace>();

/**
 * Whether a script may have an import() in its code. Most that are written in one are types in comments,
 * `@type {import("x")}`, for which parsing the file would be a waste. Only what cannot be code whatever comes
 * before is passed over: on a line that starts as a comment does, with nothing ahead of it that may end the
 * comment, or a template or string that the line is in. Nor is `import()` with nothing in it code, but messages
 * have it.
 */
export function mayImport(text: string): boolean {
	for (const { index } of text.matchAll(/\bimport(?:\s|\/\*[^]*?\*\/|\/\/.*)*\((?!\s*\))/g)) {
		const start = Math.max(text.lastIndexOf("\n", index), text.lastIndexOf("\r", index), text.lastIndexOf("\u2028", index), text.lastIndexOf("\u2029", index)) + 1;
		const line = text.slice(start, index);
		if (!/^\s*(\/\/|\/\*|\*\s*@)/.test(line) || /\*\/|`|\$\{/.test(line) || /\\\r?$/.test(text.slice(Math.max(0, start - 3), start - 1))) return true;
	}
	return false;
}

/** A script's source with its import() led to __kw_import. */
export function importsRewritten(text: string, parse: Parse, evals = false): string {
	let tree: any;
	try {
		tree = parse(text.startsWith("#!") ? "//" + text.slice(2) : text, { ecmaVersion: "latest", sourceType: "script", allowReturnOutsideFunction: true });
	} catch {
		return text;
	}
	const edits: Edit[] = [];
	walk(tree, (n) => {
		if (n.type === "ImportExpression") edits.push([n.start, n.start + "import".length, "__kw_import"]);
		else if (evals && n.type === "CallExpression") evalOfImport(n, edits);
	});
	return edits.length ? splice(text, edits) : text;
}


/** What is to be known of a script to run it in a context (script.ts). */
export interface Script {
	/** Its code as it is run there; and with checks of the time in its loops. */
	code: string;
	timed(): string;
	strict: boolean;
	/** The names it gives to the global object. */
	vars: string[];
	functions: string[];
	/** Of functions in blocks, which are in the scope that the script is run in until then. */
	inner: string[];
	lexical: string[];
	/** Names it asks typeof of. */
	typeofs: Set<string>;
	imports: boolean;
	/** It calls eval() by its name. */
	evals: boolean;
}

/** A module with checks of the time in its loops. */
export function ticking(text: string, parse: Parse): string {
	const ticks: Edit[] = [];
	walk(parse(text, { ecmaVersion: "latest", sourceType: "module" }), (n) => LOOPS.has(n.type) && tickIn(n.body, ticks));
	return splice(text, ticks);
}
const tickIn = (body: any, to: Edit[]): void => {
	if (body.type === "BlockStatement") to.push([body.start, body.start + 1, "{__kw_tick();"]);
	else to.push([body.start, body.start, "{__kw_tick();"], [body.end, body.end, "}"]);
};
const LOOPS = new Set(["WhileStatement", "DoWhileStatement", "ForStatement", "ForInStatement", "ForOfStatement"]);
const STATEMENTS = ["body", "consequent", "alternate", "block", "handler", "finalizer", "cases"];
const isStrict = (body: any[]): any => {
	for (const s of body) {
		if (s.type !== "ExpressionStatement" || typeof s.directive !== "string") return undefined;
		if (s.directive === "use strict") return s;
	}
};

export const typeofs = (text: string): Set<string> => new Set([...text.matchAll(/\btypeof[\s(]+([$\w]+)/g)].map((m) => m[1]!));

/** A script; throws what is wrong with its syntax. `context`: it is for another than the program's own. */
export function analyze(text: string, parse: Parse, context: boolean): Script {
	const tree = parse(text, { ecmaVersion: "latest", sourceType: "script" });
	const strict = isStrict(tree.body), edits: Edit[] = [], ticks: Edit[] = [];
	const vars = new Set<string>(), inner = new Set<string>(), functions: string[] = [], lexical: string[] = [];
	let imports = false;
	for (const s of tree.body) {
		if (s.type === "FunctionDeclaration") functions.push(s.id.name);
		else if (s.type === "ClassDeclaration") lexical.push(s.id.name);
		else if (s.type === "VariableDeclaration" && s.kind !== "var") for (const d of s.declarations) bound(d.id, lexical);
	}
	// What belongs to the script itself, in whatever block.
	const statements = (n: any, top: boolean, head: boolean): void => {
		if (!n) return;
		if (Array.isArray(n)) {
			for (const s of n) statements(s, top, false);
			return;
		}
		if (n.type === "VariableDeclaration" && n.kind === "var") {
			for (const d of n.declarations) for (const name of bound(d.id, [])) vars.add(name);
			// eval() of strict code keeps its variables to itself: there they are only assigned to, being the global's.
			if (strict) {
				if (head) edits.push([n.start, n.start + 3, "   "]);
				else {
					edits.push([n.start, n.start + 3, "for("]);
					const semicolon = text[n.end - 1] === ";";
					edits.push([semicolon ? n.end - 1 : n.end, n.end, ";false;);"]);
				}
			}
			return;
		}
		if (n.type === "FunctionDeclaration") {
			if (!top && !strict && !n.async && !n.generator) inner.add(n.id.name);
			return;
		}
		if (n.type === "ForStatement") statements(n.init?.type === "VariableDeclaration" ? n.init : undefined, false, true);
		if (n.type === "ForInStatement" || n.type === "ForOfStatement") statements(n.left.type === "VariableDeclaration" ? n.left : undefined, false, true);
		if (/Statement$|^(SwitchCase|CatchClause)$/.test(n.type) && n.type !== "ExpressionStatement") for (const key of STATEMENTS) if (n[key] && typeof n[key] === "object") statements(n[key], false, false);
	};
	for (const s of tree.body) statements(s, true, false);
	const walkThis = (n: any): void => {
		if (n.type === "ThisExpression") edits.push([n.start, n.end, "__kw_this(this)"]);
		for (const key in n) {
			const v = n[key];
			for (const x of Array.isArray(v) ? v : [v]) if (x && typeof x.type === "string" && x.type !== "FunctionExpression" && x.type !== "FunctionDeclaration" && !(/^(Class|PropertyDefinition|StaticBlock)/.test(x.type))) walkThis(x);
		}
	};
	const visit = (n: any, strict: boolean): void => {
		if (n.type === "ImportExpression") {
			imports = true;
			edits.push([n.start, n.start + "import".length, "__kw_import"]);
		} else if (LOOPS.has(n.type)) tickIn(n.body, ticks);
		else if (/^Class/.test(n.type)) strict = true;
		else if (FUNCTIONS.has(n.type) && n.body.type === "BlockStatement") strict ||= !!isStrict(n.body.body);
		// A function that is called where it is written, with nothing to be `this`: it is the global object.
		if (context && !strict && n.type === "CallExpression" && n.callee.type === "FunctionExpression" && !isStrict(n.callee.body.body)) walkThis(n.callee.body);
		for (const key in n) {
			const v = n[key];
			for (const x of Array.isArray(v) ? v : [v]) if (x && typeof x.type === "string") visit(x, strict);
		}
	};
	visit(tree, !!strict);
	const cells = (names: string[]) => names.map((n) => `${JSON.stringify(n)}:[()=>${n},(__kw_v)=>{${n}=__kw_v}]`).join(",");
	let end = "";
	const names = [...new Set(lexical)];
	if (strict && (names.length || functions.length)) edits.push([strict.end, strict.end, `;const __kw_x=__kw_begin({${cells([...functions, ...names])}});`]);
	else if (names.length) end = `\nfunction __kw_lexical(){return{${cells(names)}}}`;
	const made = (all: Edit[]) => splice(text, all) + end;
	return {
		code: made(edits), timed: () => made([...edits, ...ticks]), strict: !!strict, vars: [...vars].filter((n) => !functions.includes(n)), functions: [...new Set(functions)], inner: [...inner].filter((n) => !functions.includes(n) && !names.includes(n)),
		lexical: names, typeofs: typeofs(text), imports, evals: /\beval\s*(\?\.)?\(/.test(text),
	};
}
