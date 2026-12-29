// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// ES modules where the engine's own cannot reach the guest's files: each
// module's source is rewritten (parsed with the acorn that Node ships) into
// a generator function, then linked and evaluated here. It takes the same
// resolve and load hooks as Node's engine (../esm.ts), which also give
// CommonJS files and builtins as ES modules.
//
// Imports are live without rewriting what uses them: the module's function
// is made inside `with (scope)`, where scope has a getter per imported name.
// One difference shows: an imported function called by name gets that
// object as `this`, not undefined. Exports are getters, registered before
// the first `yield`, so hoisted functions work across cycles.
//
// Given the guest's files (useFiles), it fetches a module's relative imports
// together and keeps the rewritten modules for the next start (cache.ts).

import { filePath, type Hooks } from "../esm.ts";
import type { ModuleFiles } from "../modfiles.ts";
import { compileFunction } from "./engine.ts";
import { createCache, type Import, type Rewritten } from "./cache.ts";

export interface EsmDeps {
	/** acorn's parse. */
	parse(source: string, options: object): any;
	/** A builtin the hooks leave to the platform (path, util, ...). */
	platformBuiltin(name: string): any;
}

type Getter = () => unknown;
interface Record_ {
	url: string;
	local: Map<string, Getter>;
	/** export { a as b } from "x", export * as ns from "x" */
	indirect: Map<string, [specifier: string, imported: string]>;
	/** export * from "x" */
	stars: string[];
	imports: Import[];
	deps: Map<string, Record_>;
	scope: object;
	namespace?: object;
	linked?: boolean;
	async: boolean;
	/** A JSON module: every import of it must say so. */
	json?: boolean;
	step?: Generator | AsyncGenerator;
	done?: boolean;
	/** Its body is on the stack. */
	evaluating?: boolean;
	running?: Promise<unknown>;
	failed?: { error: unknown };
}

const err = (code: string, message: string) => Object.assign(new Error(message), { code });
const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);

/** Every node of a tree; `inFunction` tells whether one is inside a function. */
function walk(node: any, visit: (n: any, inFunction: boolean) => void, inFunction = false): void {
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
function bound(pattern: any, out: string[]): string[] {
	if (!pattern) return out;
	if (pattern.type === "Identifier") out.push(pattern.name);
	else if (pattern.type === "ObjectPattern") for (const p of pattern.properties) bound(p.type === "RestElement" ? p.argument : p.value, out);
	else if (pattern.type === "ArrayPattern") for (const e of pattern.elements) bound(e, out);
	else if (pattern.type === "RestElement") bound(pattern.argument, out);
	else if (pattern.type === "AssignmentPattern") bound(pattern.left, out);
	return out;
}

type Edit = [start: number, end: number, text: string];
/** Apply edits that do not overlap, keeping the lines where they were. */
function splice(source: string, edits: Edit[]): string {
	edits.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
	let out = "", at = 0;
	for (const [start, end, text] of edits) {
		out += source.slice(at, start) + text + "\n".repeat(source.slice(start, end).split("\n").length - 1);
		at = end;
	}
	return out + source.slice(at);
}

const nameOf = (n: any): string => (n.type === "Identifier" ? n.name : n.value);

/** A module's source as the body of its factory function, and what it imports and re-exports. */
function rewrite(url: string, text: string, parse: EsmDeps["parse"]): Rewritten {
	const imports: Import[] = [];
	const indirect: Rewritten["indirect"] = [];
	const stars: string[] = [];
	let async = false;
	if (text.startsWith("#!")) text = "//" + text.slice(2);
	let tree: any;
	try {
		tree = parse(text, { ecmaVersion: "latest", sourceType: "module" });
	} catch (e: any) {
		throw new SyntaxError(`${String(e.message).replace(/ \(\d+:\d+\)$/, "")}\n    at ${url}:${e.loc?.line}:${(e.loc?.column ?? 0) + 1}`);
	}
	const edits: Edit[] = [];
	const exported: [string, string][] = [];
	let setName = "";
	for (const n of tree.body) {
		if (n.type === "ImportDeclaration") {
			const names: [string, string][] = n.specifiers.map((s: any) =>
				[s.local.name, s.type === "ImportDefaultSpecifier" ? "default" : s.type === "ImportNamespaceSpecifier" ? "*" : nameOf(s.imported)]);
			const type = n.attributes?.find((a: any) => nameOf(a.key) === "type")?.value.value;
			imports.push({ specifier: n.source.value, type, names });
			edits.push([n.start, n.end, ";"]);
		} else if (n.type === "ExportAllDeclaration") {
			if (n.exported) indirect.push([nameOf(n.exported), [n.source.value, "*"]]);
			else stars.push(n.source.value);
			edits.push([n.start, n.end, ";"]);
		} else if (n.type === "ExportNamedDeclaration") {
			const d = n.declaration;
			if (d) {
				const names = d.type === "VariableDeclaration" ? d.declarations.reduce((out: string[], x: any) => bound(x.id, out), []) : [d.id.name];
				for (const name of names) exported.push([name, name]);
				edits.push([n.start, d.start, ""]);
			} else if (n.source) {
				for (const s of n.specifiers) indirect.push([nameOf(s.exported), [n.source.value, nameOf(s.local)]]);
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
	walk(tree, (n, inFunction) => {
		if (n.type === "ImportExpression") edits.push([n.start, n.start + "import".length, "__kw_import"]);
		else if (n.type === "MetaProperty" && n.meta.name === "import") edits.push([n.start, n.end, "__kw_meta"]);
		else if (!inFunction && (n.type === "AwaitExpression" || (n.type === "ForOfStatement" && n.await) || (n.type === "VariableDeclaration" && n.kind === "await using"))) async = true;
	});

	const getters = exported.map(([name, local]) => `[${JSON.stringify(name)},()=>${local}]`).join(",");
	const head = `${async ? "async " : ""}function*(){"use strict";${setName}yield __kw_export([${getters}]);`;
	// The parentheses make V8 compile the module's body at once instead of skimming it and parsing it again.
	return { imports, indirect, stars, async, body: `with(__kw_scope){return (${head}${splice(text, edits)}\n})}\n//# sourceURL=${url}` };
}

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
function importsRewritten(text: string, parse: EsmDeps["parse"]): string {
	let tree: any;
	try {
		tree = parse(text.startsWith("#!") ? "//" + text.slice(2) : text, { ecmaVersion: "latest", sourceType: "script", allowReturnOutsideFunction: true });
	} catch {
		return text;
	}
	const edits: Edit[] = [];
	walk(tree, (n) => {
		if (n.type === "ImportExpression") edits.push([n.start, n.start + "import".length, "__kw_import"]);
	});
	return edits.length ? splice(text, edits) : text;
}

/** Names the rewriting a cache is of: it changes with the code that does it. */
function rewritingVersion(): string {
	let h = 0x811c9dc5;
	const code = [rewrite, importsRewritten, walk, bound, splice].join("");
	for (let i = 0; i < code.length; i++) h = Math.imul(h ^ code.charCodeAt(i), 0x01000193);
	return (h >>> 0).toString(16);
}

/** Taken before the program can have another (platform.ts). */
const { URL, TextDecoder, atob } = globalThis; // the program gets others (globals.ts)

export function createEsmEngine(deps: EsmDeps) {
	let hooks: Hooks | undefined;
	const records = new Map<string, Record_>();
	let cache: ReturnType<typeof createCache> | undefined;

	const resolve = (specifier: string, parentURL: string | undefined): string => {
		if (specifier.startsWith("data:")) return specifier;
		return hooks!.resolve(specifier, { parentURL, conditions: ["node", "import"] }, (s) => {
			throw err("ERR_UNSUPPORTED_ESM_URL_SCHEME", `Only URLs with a scheme in: file, data, and node are supported. Received '${s}'`);
		}).url;
	};

	function blank(url: string): Record_ {
		return { url, local: new Map(), indirect: new Map(), stars: [], imports: [], deps: new Map(), scope: Object.create(null), async: false };
	}
	/** A module with nothing to run (a builtin, JSON): each name is read when it is used, as some load a module of their own. */
	function synthetic(url: string, names: [string, Getter][]): Record_ {
		const r = blank(url);
		for (const [name, get] of names) r.local.set(name, get);
		r.done = true;
		return r;
	}

	function source(url: string, type: string | undefined): { format: string; source: string } | { format: "builtin" } {
		if (url.startsWith("data:")) {
			const m = /^data:([^,;]*)((?:;[^,;]*)*),(.*)$/s.exec(url);
			if (!m) throw err("ERR_INVALID_URL", `Invalid URL: ${url}`);
			const text = m[2]!.includes(";base64") ? new TextDecoder().decode(Uint8Array.from(atob(m[3]!), (c) => c.charCodeAt(0))) : decodeURIComponent(m[3]!);
			if (m[1] === "application/json") return { format: "json", source: text };
			if (m[1] !== "text/javascript") throw err("ERR_UNKNOWN_MODULE_FORMAT", `Unknown module format: ${m[1]} for URL ${url}`);
			return { format: "module", source: text };
		}
		const r = hooks!.load(url, { importAttributes: type ? { type } : {} }, () => ({ format: "builtin" }));
		return r as { format: string; source: string };
	}

	/** The record of one module, not yet those it imports. */
	function create(url: string, type: string | undefined): Record_ {
		const file = cache && !type && url.startsWith("file:");
		if (file) {
			const made = cache!.get(url);
			if (made) return instantiate(url, made);
			cache!.prefetch([url]);
		}
		const loaded = source(url, type);
		if (loaded.format === "builtin") {
			const m = deps.platformBuiltin(url.slice(5));
			return synthetic(url, [...Object.keys(m).map((k): [string, Getter] => [k, () => m[k]]), ["default", () => m]]);
		}
		const text = String((loaded as { source: string }).source);
		if (loaded.format === "json") {
			const value = JSON.parse(text.replace(/^\uFEFF/, ""));
			const r = synthetic(url, [["default", () => value]]);
			r.json = true;
			return r;
		}
		// A module that is not a file's own text is kept by what it was made from.
		const own = file && cache!.cacheable(url);
		const made = cache && !own ? cache.memo(`${url}\n${text}`, () => rewrite(url, text, deps.parse)) : rewrite(url, text, deps.parse);
		if (own) cache!.put(url, made);
		return instantiate(url, made);
	}

	/** The record of a module, made with those it imports. */
	function discover(url: string, type?: string): Record_ {
		let r = records.get(url);
		if (r) {
			if (r.json && type !== "json") throw err("ERR_IMPORT_ATTRIBUTE_MISSING", `Module "${url}" needs an import attribute of "type: json"`);
			return r;
		}
		r = create(url, type);
		records.set(url, r);
		try {
			const wanted: [string, string?][] = [
				...r.imports.map((i): [string, string?] => [i.specifier, i.type]),
				...[...r.indirect.values()].map(([s]): [string] => [s]),
				...r.stars.map((s): [string] => [s]),
			];
			// Relative imports name their files: look at them together before resolving each.
			if (cache && url.startsWith("file:")) {
				const next = wanted.filter(([s, t]) => !t && /^\.{0,2}\//.test(s) && !r!.deps.has(s)).map(([s]) => new URL(s, url).href);
				cache.prefetch(next.filter((u) => !records.has(u)));
			}
			for (const [specifier, t] of wanted) {
				if (!r.deps.has(specifier)) r.deps.set(specifier, discover(resolve(specifier, url), t));
			}
		} catch (e) {
			records.delete(url);
			throw e;
		}
		return r;
	}

	/** A rewritten module made ready to link: its function created, its exports registered. */
	function instantiate(url: string, made: Rewritten): Record_ {
		const r = blank(url);
		r.imports = made.imports;
		r.indirect = new Map(made.indirect);
		r.stars = made.stars;
		r.async = made.async;
		const factory = compileFunction(["__kw_scope", "__kw_export", "__kw_meta", "__kw_import"], made.body);
		const meta: Record<string, unknown> = Object.create(null);
		meta.url = url;
		if (url.startsWith("file:")) {
			meta.filename = filePath(url);
			meta.dirname = (meta.filename as string).replace(/\/[^/]*$/, "") || "/";
		}
		meta.resolve = (s: string) => resolve(s, url);
		const register = (list: [string, Getter][]) => {
			for (const [name, get] of list) r.local.set(name, get);
		};
		r.step = factory(r.scope, register, meta, (s: unknown, options?: any) => dynamicImport(s, url, options))() as Generator;
		// Runs to the yield at once, for an async generator too.
		r.step.next();
		return r;
	}

	function exportNames(r: Record_, seen = new Set<Record_>()): Set<string> {
		const names = new Set<string>([...r.local.keys(), ...r.indirect.keys()]);
		if (seen.has(r)) return names;
		seen.add(r);
		for (const s of r.stars) for (const n of exportNames(r.deps.get(s)!, seen)) if (n !== "default") names.add(n);
		return names;
	}
	function lookup(r: Record_, name: string, seen = new Set<Record_>()): Getter | undefined {
		const local = r.local.get(name);
		if (local) return local;
		const via = r.indirect.get(name);
		if (via) {
			const from = r.deps.get(via[0])!;
			if (via[1] === "*") return () => namespace(from);
			return seen.has(r) ? undefined : lookup(from, via[1], seen.add(r));
		}
		if (name === "default" || seen.has(r)) return undefined;
		seen.add(r);
		for (const s of r.stars) {
			const found = lookup(r.deps.get(s)!, name, seen);
			if (found) return found;
		}
		return undefined;
	}
	function namespace(r: Record_): object {
		if (r.namespace) return r.namespace;
		const ns = (r.namespace = Object.create(null));
		for (const name of [...exportNames(r)].sort()) {
			const get = lookup(r, name);
			if (get) Object.defineProperty(ns, name, { enumerable: true, get });
		}
		Object.defineProperty(ns, Symbol.toStringTag, { value: "Module" });
		return Object.preventExtensions(ns);
	}
	function link(r: Record_): void {
		if (r.linked) return;
		r.linked = true;
		try {
			for (const i of r.imports) {
				const from = r.deps.get(i.specifier)!;
				for (const [local, imported] of i.names) {
					const get = imported === "*" ? () => namespace(from) : lookup(from, imported);
					if (!get) throw new SyntaxError(`The requested module '${i.specifier}' does not provide an export named '${imported}'`);
					Object.defineProperty(r.scope, local, { get });
				}
			}
			for (const dep of r.deps.values()) link(dep);
		} catch (e) {
			r.linked = false;
			throw e;
		}
	}

	/** The modules to run, each after those it imports. */
	function order(r: Record_, out: Record_[] = [], seen = new Set<Record_>()): Record_[] {
		if (seen.has(r) || r.done) return out;
		seen.add(r);
		for (const dep of r.deps.values()) order(dep, out, seen);
		out.push(r);
		return out;
	}
	/** Whether a module or one it imports awaits at its top level. */
	const awaits = (r: Record_, seen = new Set<Record_>()): boolean =>
		r.async || (!seen.has(r) && (seen.add(r), [...r.deps.values()].some((d) => awaits(d, seen))));

	function run(r: Record_): Promise<unknown> | undefined {
		if (r.failed) throw r.failed.error;
		if (r.done) return undefined;
		if (r.running) return r.running;
		// Met again inside its own evaluation: an import cycle goes on without it.
		if (r.evaluating) return undefined;
		const fail = (error: unknown): never => {
			r.failed = { error };
			throw error;
		};
		let result: any;
		r.evaluating = true;
		try {
			result = r.step!.next();
		} catch (e) {
			fail(e);
		} finally {
			r.evaluating = false;
		}
		if (!r.async) {
			r.done = true;
			return undefined;
		}
		return (r.running = (result as Promise<unknown>).then(() => {
			r.done = true;
		}, fail));
	}
	/** Run a list of modules; a promise if one of them awaits at its top level. */
	function evaluate(list: Record_[], from = 0): Promise<unknown> | undefined {
		for (let i = from; i < list.length; i++) {
			const waiting = run(list[i]!);
			if (waiting) return waiting.then(() => evaluate(list, i + 1));
		}
		return undefined;
	}

	function load(url: string, type?: string): { record: Record_; list: Record_[] } {
		const record = discover(url, type);
		cache?.settle();
		link(record);
		if (record.failed) throw record.failed.error;
		return { record, list: order(record) };
	}

	function dynamicImport(specifier: unknown, parentURL: string | undefined, options?: any): Promise<object> {
		return Promise.resolve().then(async () => {
			const { record, list } = load(resolve(String(specifier), parentURL), options?.with?.type);
			await evaluate(list);
			return namespace(record);
		});
	}

	return {
		registerHooks(h: Hooks): void {
			hooks = h;
		},
		useFiles(files: ModuleFiles): void {
			cache = createCache(files, rewritingVersion(), (url) => records.has(url));
		},
		dynamicImport,
		importEsm(url: string): Promise<object> {
			try {
				const { record, list } = load(url);
				const waiting = evaluate(list);
				return waiting ? waiting.then(() => namespace(record)) : Promise.resolve(namespace(record));
			} catch (e) {
				return Promise.reject(e);
			}
		},
		/** require() of an ES module: only a graph that does not await. */
		requireEsm(url: string): any {
			const { record, list } = load(url);
			if (list.some((m) => m.evaluating)) throw err("ERR_REQUIRE_CYCLE_MODULE", `Cannot require() ES Module ${url} in a cycle`);
			if (awaits(record)) throw err("ERR_REQUIRE_ASYNC_MODULE", `require() cannot be used on an ESM graph with top-level await. Use import() instead: ${url}`);
			evaluate(list);
			const ns = namespace(record) as any;
			if ("module.exports" in ns) return ns["module.exports"];
			// As Node: with a default export, marked for what transpiled `import x from` looks for.
			if (!("default" in ns) || "__esModule" in ns) return ns;
			const marked = Object.create(null);
			for (const name of Object.keys(ns)) Object.defineProperty(marked, name, { enumerable: true, get: () => ns[name] });
			Object.defineProperty(marked, "__esModule", { enumerable: true, value: true });
			Object.defineProperty(marked, Symbol.toStringTag, { value: "Module" });
			return Object.preventExtensions(marked);
		},
		/** A CommonJS or eval source with its import() led here; the same text if there is none, or it does not parse. */
		rewriteImports(text: string): string {
			if (!mayImport(text)) return text;
			const make = () => importsRewritten(text, deps.parse);
			// A NUL first: apart from the modules' keys, which start with their URL.
			return cache ? cache.memo(`\0${text}`, make) : make();
		},
	};
}
