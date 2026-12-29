// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// ES modules for the guest. The platform's own ESM engine (Node's, through
// module.registerHooks) does the linking and evaluation; this file is what
// the hooks answer with: how a specifier resolves (resolve.ts, on the
// guest's files), what format a file is and what its source is (read from
// the guest), how a CommonJS module looks to `import` (its names come from
// a lexer, its value from the runtime's own CommonJS loader) and how a
// builtin looks to `import` (the runtime's own `fs`, `process`, ...).
// Nothing here touches the platform's file system or knows which platform
// it is; a platform with another ESM engine reuses these parts.

import { SCHEME_ONLY } from "./nodemods.ts";
import type { Resolver } from "./resolve.ts";

export interface ResolveContext {
	parentURL?: string;
	conditions?: string[];
	importAttributes?: Record<string, string>;
}
export interface ResolveResult {
	url: string;
	format?: string | null;
	importAttributes?: Record<string, string>;
	shortCircuit?: boolean;
}
export interface LoadContext {
	format?: string | null;
	conditions?: string[];
	importAttributes?: Record<string, string>;
}
export interface LoadResult {
	format: string;
	source?: string | Uint8Array | null;
	shortCircuit?: boolean;
}
/** The hooks node:module's registerHooks takes (synchronous, in-thread). */
export interface Hooks {
	resolve(specifier: string, context: ResolveContext, next: (s: string, c?: ResolveContext) => ResolveResult): ResolveResult;
	load(url: string, context: LoadContext, next: (u: string, c?: LoadContext) => LoadResult): LoadResult;
}

export interface EsmHost {
	path: typeof import("node:path").posix;
	resolver: Resolver;
	cwd(): string;
	readSource(file: string): string;
	/** Whether the platform's own module of this name is what the guest gets (no `import` wrapper needed). */
	isNativeBuiltin(name: string): boolean;
	/** The guest's builtin (throws for the refused ones), or undefined when there is none of that name. */
	builtin(name: string): any;
	/** Try to compile a CommonJS source: throws a SyntaxError when it is not CommonJS. */
	checkCjs?(source: string, filename: string): void;
	/** Told of each file that is loaded. */
	loaded?: (url: string) => void;
}

/** Where the generated wrappers find the runtime (per thread). */
export const CJS_KEY = Symbol.for("nodecompat.cjs");
export const BUILTIN_KEY = Symbol.for("nodecompat.builtin");

const err = (code: string, message: string) => Object.assign(new Error(message), { code });

export function fileUrl(p: string): string {
	return "file://" + encodeURI(p).replace(/[?#]/g, encodeURIComponent);
}
export function filePath(url: string): string {
	// Most need no parsing, which shows when there are thousands.
	if (url.startsWith("file:///") && !/[%?#\\]|\/\.\.?(\/|$)/.test(url)) return url.slice(7);
	return decodeURIComponent(new URL(url).pathname);
}

/** Whether a syntax error says that the source is an ES module (so a typeless .js should be one). */
export function isEsmSyntaxError(e: unknown): boolean {
	return e instanceof SyntaxError && /import statement outside a module|Unexpected token 'export'|Cannot use 'import.meta' outside a module|await is only valid|Unexpected reserved word|Unexpected identifier 'await'/.test(e.message);
}
const ESM_HINT = /(^|[;\n}])\s*(import\s*[\w${*'"]|export\s+[\w{*]|export\s*\{)|\bimport\.meta\b|\bawait\b/;

export type Format = "module" | "commonjs" | "json";

export function createEsm(host: EsmHost) {
	const { path, resolver } = host;

	/** The format of a file by its extension and package scope; typeless .js is sniffed. */
	function formatOf(file: string, source?: () => string): Format {
		const ext = path.extname(file);
		if (ext === ".mjs") return "module";
		if (ext === ".cjs") return "commonjs";
		if (ext === ".json") return "json";
		if (ext === ".node") throw err("ERR_UNKNOWN_FILE_EXTENSION", `Unknown file extension ".node" for ${file}`);
		if (ext !== ".js" && ext !== "") throw err("ERR_UNKNOWN_FILE_EXTENSION", `Unknown file extension "${ext}" for ${file}`);
		const t = resolver.typeOf(file);
		if (t === "module") return "module";
		if (t === "commonjs" || ext === "") return "commonjs";
		// No "type": CommonJS unless it only compiles as a module.
		return isModule((source ?? (() => host.readSource(file)))(), file) ? "module" : "commonjs";
	}
	/** Whether a source only compiles as a module. */
	function isModule(src: string, file: string): boolean {
		if (!ESM_HINT.test(src) || !host.checkCjs) return false;
		try {
			host.checkCjs(src, file);
		} catch (e) {
			return isEsmSyntaxError(e);
		}
		return false;
	}

	// -- CommonJS names -------------------------------------------------------
	/** Positions of comments, so that patterns inside them are not taken. */
	function blank(src: string): string {
		let out = "", i = 0;
		const n = src.length;
		let prev = ""; // last significant char, to tell a regex from a division
		while (i < n) {
			const c = src[i]!, d = src[i + 1];
			if (c === "/" && d === "/") {
				while (i < n && src[i] !== "\n") i++;
			} else if (c === "/" && d === "*") {
				const e = src.indexOf("*/", i + 2);
				i = e < 0 ? n : e + 2;
				out += " ";
			} else if (c === '"' || c === "'") {
				let j = i + 1;
				while (j < n && src[j] !== c && src[j] !== "\n") j += src[j] === "\\" ? 2 : 1;
				out += src.slice(i, j + 1);
				i = j + 1;
				prev = c;
			} else if (c === "`") {
				let j = i + 1, depth = 0;
				while (j < n) {
					if (src[j] === "\\") j += 2;
					else if (depth === 0 && src[j] === "`") break;
					else if (src[j] === "$" && src[j + 1] === "{") { depth++; j += 2; } else if (depth > 0 && src[j] === "}") { depth--; j++; } else j++;
				}
				out += '""';
				i = j + 1;
				prev = '"';
			} else if (c === "/" && (prev === "" || "(,=:[!&|?{};+-*%<>~^".includes(prev))) {
				let j = i + 1, cls = false;
				while (j < n && src[j] !== "\n" && (cls || src[j] !== "/")) {
					if (src[j] === "\\") j++;
					else if (src[j] === "[") cls = true;
					else if (src[j] === "]") cls = false;
					j++;
				}
				out += "/ /";
				i = j + 1;
				prev = "/";
			} else {
				out += c;
				if (!/\s/.test(c)) prev = c;
				i++;
			}
		}
		return out;
	}
	/** What a string literal says. */
	const strKey = (s: string): string => {
		if (!s.includes("\\")) return s.slice(1, -1);
		return s.slice(1, -1).replace(/\\(?:u\{([0-9a-f]+)\}|u([0-9a-f]{4})|x([0-9a-f]{2})|([^]))/gi, (_, a, b, c, other: string) =>
			(other ? ({ n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", 0: "\0" } as Record<string, string>)[other] ?? other : String.fromCodePoint(parseInt(a ?? b ?? c, 16))));
	};

	function cjsNames(file: string, depth = 0, seen = new Set<string>()): string[] {
		if (seen.has(file) || depth > 8) return [];
		seen.add(file);
		let raw: string;
		try {
			raw = host.readSource(file);
		} catch {
			return [];
		}
		const src = blank(raw);
		const names = new Set<string>();
		const reexport = (spec: string) => {
			try {
				const r = resolver.resolve(spec, path.dirname(file), file, "require");
				if (/\.c?js$/.test(r) || path.extname(r) === "") for (const n of cjsNames(r, depth + 1, seen)) names.add(n);
			} catch { /* a builtin or something missing: nothing to re-export */ }
		};
		let m: RegExpExecArray | null;
		const assign = /(?<![.\w$])(?:module\s*\.\s*)?exports\s*(?:\.\s*([A-Za-z_$][\w$]*)|\[\s*('[^'\n]+'|"[^"\n]+")\s*\])\s*=(?!=)/g;
		while ((m = assign.exec(src))) names.add(m[1] ?? strKey(m[2]!));
		const define = /Object\s*\.\s*defineProperty\s*\(\s*(?:module\s*\.\s*)?exports\s*,\s*('[^'\n]+'|"[^"\n]+")/g;
		while ((m = define.exec(src))) names.add(strKey(m[1]!));
		const whole = /(?<![.\w$])module\s*\.\s*exports\s*=(?!=)\s*/g;
		while ((m = whole.exec(src))) {
			const rest = src.slice(whole.lastIndex);
			const req = /^require\s*\(\s*('[^'\n]+'|"[^"\n]+")\s*\)/.exec(rest);
			if (req) reexport(strKey(req[1]!));
			else if (rest[0] === "{") for (const k of objectKeys(rest, reexport)) names.add(k);
		}
		const star = /(?:__exportStar|__export)\s*\(\s*require\s*\(\s*('[^'\n]+'|"[^"\n]+")\s*\)/g;
		while ((m = star.exec(src))) reexport(strKey(m[1]!));
		const babel = /Object\s*\.\s*keys\s*\(\s*([\w$]+)\s*\)\s*\.\s*forEach/g;
		while ((m = babel.exec(src))) {
			const decl = new RegExp(`(?:var|let|const)\\s+${m[1]!.replace(/\$/g, "\\$")}\\s*=\\s*(?:_interopRequireWildcard\\()?require\\(\\s*('[^'\\n]+'|"[^"\\n]+")`).exec(src);
			if (decl) reexport(strKey(decl[1]!));
		}
		names.delete("default");
		return [...names].filter((n) => n !== "module.exports" && !/[\ud800-\udfff]/u.test(n));
	}
	/** The keys of an object literal that starts at s[0] (`{`), as far as it is simple. */
	function objectKeys(s: string, reexport: (spec: string) => void): string[] {
		const keys: string[] = [];
		let i = 1;
		const n = s.length;
		const ws = () => { while (i < n && /\s/.test(s[i]!)) i++; };
		const skipValue = () => {
			let depth = 0;
			while (i < n) {
				const c = s[i]!;
				if (c === '"' || c === "'") {
					i++;
					while (i < n && s[i] !== c) i += s[i] === "\\" ? 2 : 1;
				} else if ("([{".includes(c)) depth++;
				else if (")]}".includes(c)) {
					if (depth === 0) return;
					depth--;
				} else if (c === "," && depth === 0) return;
				i++;
			}
		};
		for (;;) {
			ws();
			if (i >= n || s[i] === "}") break;
			if (s.startsWith("...", i)) {
				i += 3;
				const r = /^require\s*\(\s*('[^'\n]+'|"[^"\n]+")\s*\)/.exec(s.slice(i));
				if (r) reexport(strKey(r[1]!));
				skipValue();
			} else {
				const k = /^(?:([A-Za-z_$][\w$]*)|('[^'\n]*'|"[^"\n]*"))/.exec(s.slice(i));
				if (!k) break;
				i += k[0].length;
				const key = k[1] ?? strKey(k[2]!);
				ws();
				if (s[i] === ":") {
					i++;
					keys.push(key);
					skipValue();
				} else if (s[i] === "(") {
					// a method: `name(...) {...}`
					keys.push(key);
					skipValue();
				} else if (s[i] === "," || s[i] === "}") keys.push(key);
				else break;
			}
			ws();
			if (s[i] === ",") i++;
			else break;
		}
		return keys;
	}

	const lit = (s: string) => JSON.stringify(s);
	/** The ES module that stands for a CommonJS file: its names are the lexer's, its value is what the runtime's CommonJS loader makes of it. */
	function cjsWrapper(file: string): string {
		const names = cjsNames(file).filter((n) => n !== "__proto__");
		let out = `const m = globalThis[Symbol.for("nodecompat.cjs")](${lit(file)});\nexport default m;\nexport { m as "module.exports" };\n`;
		names.forEach((n, i) => {
			out += `let _${i} = m == null ? undefined : m[${lit(n)}]; export { _${i} as ${lit(n)} };\n`;
		});
		return out;
	}
	/** The ES module that stands for a builtin the runtime provides itself. */
	function builtinWrapper(name: string): string {
		const m = host.builtin(name);
		const names: string[] = [];
		for (const k in m) if (k !== "default") names.push(k);
		let out = `const m = globalThis[Symbol.for("nodecompat.builtin")](${lit(name)});\nexport default m;\n`;
		names.forEach((n, i) => {
			out += `let _${i} = m[${lit(n)}]; export { _${i} as ${lit(n)} };\n`;
		});
		return out;
	}

	const builtinName = (spec: string): string | undefined => (spec.startsWith("node:") ? spec.slice(5) : !SCHEME_ONLY.has(spec) && isBuiltinName(spec) ? spec : undefined);
	function isBuiltinName(n: string): boolean {
		try {
			return host.builtin(n) !== undefined;
		} catch {
			return true; // refused: still a builtin, and importing it fails the way require does
		}
	}

	/** The source of a program that is no file, by its URL. */
	const given = new Map<string, string>();

	const hooks: Hooks = {
		resolve(specifier, context, next) {
			const bn = builtinName(specifier);
			if (bn !== undefined) {
				if (specifier.startsWith("node:") && !isBuiltinName(bn)) throw err("ERR_UNKNOWN_BUILTIN_MODULE", `No such built-in module: ${specifier}`);
				// The engine caches by URL: a platform entry that imported `node:process` or `node:module` statically would make them the platform's own for everyone.
				return { url: "node:" + bn, format: "builtin", shortCircuit: true };
			}
			const parent = context.parentURL;
			let fromFile: string;
			if (parent && parent.startsWith("file:")) fromFile = filePath(parent);
			else if (parent && parent.startsWith("/")) fromFile = parent;
			else if (!parent || /^[\w[\]-]+$/.test(parent) || parent.startsWith("[")) fromFile = path.join(host.cwd(), "[eval]");
			else return next(specifier, context);
			const mode = context.conditions?.includes("require") && !context.conditions.includes("import") ? "require" : "import";
			let found: string;
			if (specifier.startsWith("file:")) {
				const p = filePath(specifier);
				if (resolver.kind(p) !== "file") throw err("ERR_MODULE_NOT_FOUND", `Cannot find module '${p}' imported from ${fromFile}`);
				found = resolver.realpath(p);
			} else if (/^[a-z][a-z0-9+.-]*:/i.test(specifier) && !/^[a-z]:[\\/]/i.test(specifier)) {
				return next(specifier, context); // data:, https: ...
			} else {
				// A path (from the guest's require) or a specifier: both resolve against the importer.
				// A relative one is a URL, in an import: it may have what a URL encodes.
				const encoded = mode === "import" && specifier.includes("%") && /^\.{0,2}\//.test(specifier);
				if (encoded && /%2f|%5c/i.test(specifier)) throw err("ERR_INVALID_MODULE_SPECIFIER", `Invalid module "${specifier}" must not include encoded "/" or "\\" characters imported from ${fromFile}`);
				found = resolver.resolve(encoded ? decodeURIComponent(specifier) : specifier, path.dirname(fromFile), fromFile, mode);
			}
			return { url: fileUrl(found), format: undefined, shortCircuit: true };
		},
		load(url, context, next) {
			if (url.startsWith("node:")) {
				const name = url.slice(5);
				if (host.isNativeBuiltin(name)) return next(url, context);
				return { format: "module", source: builtinWrapper(name), shortCircuit: true };
			}
			if (!url.startsWith("file:")) return next(url, context);
			const text = given.get(url);
			if (text !== undefined) return { format: "module", source: text, shortCircuit: true };
			host.loaded?.(url);
			const file = filePath(url);
			let src: string | undefined;
			const read = () => (src ??= host.readSource(file));
			const format = formatOf(file, read);
			// The engine checks the import attributes in its own default load only.
			const type = context.importAttributes?.type;
			if (format === "json" && type !== "json") throw err("ERR_IMPORT_ATTRIBUTE_MISSING", `Module "${url}" needs an import attribute of "type: json"`);
			if (format !== "json" && type === "json") throw err("ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE", `Module "${url}" is not of type "json"`);
			if (format === "json") return { format: "json", source: read(), shortCircuit: true };
			if (format === "commonjs") return { format: "module", source: cjsWrapper(file), shortCircuit: true };
			return { format: "module", source: read(), shortCircuit: true };
		},
	};
	return {
		hooks, formatOf, isModule, cjsNames, cjsWrapper, builtinWrapper,
		/** Have the module of this URL be this text, for a program given with --eval or on stdin. */
		give: (url: string, text: string): void => void given.set(url, text),
	};
}
