// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Module resolution for the guest's file system, shared by the CommonJS
// loader (runtime.ts) and the ES module hooks (esm.ts). It knows no
// platform: it is given the way to look at the guest's files (stat, read,
// realpath), and the mode (require or import) picks the algorithm and the
// conditions of "exports" and "imports".

export type Kind = "file" | "dir" | null;
export type Mode = "require" | "import";

export interface ResolverEnv {
	path: typeof import("node:path").posix;
	stat(p: string): Kind;
	readText(p: string): string;
	realpath(p: string): string;
	/** What stat(), realpath() and readText() would answer for these paths, with one wait; without it each is asked by itself. */
	look?(wants: [path: string, want: Want][]): Seen[];
	/** NODE_PATH (the CommonJS loader only). */
	nodePath?: () => string | undefined;
	/** Whether packages may name native addons (the condition "node-addons"). */
	addons?: boolean;
}

/** Of a path: its kind only, a file's text too, or its real path as well. */
export type Want = "kind" | "text" | "file";
export interface Seen {
	kind: Kind;
	real?: string;
	text?: string;
}

export interface Package {
	dir: string;
	json: any;
}

export interface Resolver {
	/** Resolve a request (not a builtin, not a file: URL) to a real path; throws Node's errors. */
	resolve(request: string, fromDir: string, fromFile: string, mode: Mode): string;
	/** The package.json in this very directory, or null. */
	readPackage(dir: string): any;
	/** The nearest package.json above a file. */
	scope(file: string): Package | undefined;
	/** "module" / "commonjs" / undefined: the "type" of the nearest package.json. */
	typeOf(file: string): string | undefined;
	kind(p: string): Kind;
	realpath(p: string): string;
	/** A regular file looked at already: what kind() and realpath() would answer. */
	prime(p: string, real: string): void;
	/** The paths that kind() or realpath() found to be there. */
	looked(): string[];
	/** Answers looked up ahead of being asked for, held until forget(): what is there only, so that a file made meanwhile is found. */
	hint(p: string, kind: "file" | "dir", real: string): void;
	forget(): void;
	/**
	 * While on, resolving asks for what it is about to look at together (env.look). Off again before any of the
	 * program's code runs: what was seen and not used is dropped, since the program may change those files.
	 */
	ahead(on: boolean): void;
	/** The text of a real path seen while resolving it. */
	seenText(real: string): string | undefined;
}

const EXTS = [".js", ".json", ".node"];

const err = (code: string, message: string, extra?: object) => Object.assign(new Error(message), { code }, extra);

export function createResolver(env: ResolverEnv): Resolver {
	const path = env.path;
	const common = ["module-sync", ...env.addons === false ? [] : ["node-addons"]];
	const CONDITIONS: Record<Mode, string[]> = { require: ["node", "require", ...common], import: ["node", "import", ...common] };
	const kinds = new Map<string, Kind>();
	const hints = new Map<string, [kind: "file" | "dir", real: string]>();
	const seen = new Map<string, Seen>();
	const texts = new Map<string, string>();
	let isAhead = false;
	const kind = (p: string): Kind => {
		let k = kinds.get(p);
		if (k === undefined) kinds.set(p, (k = hints.get(p)?.[0] ?? (seen.has(p) ? seen.get(p)!.kind : env.stat(p))));
		return k;
	};
	const known = (p: string) => kinds.has(p) || hints.has(p) || seen.has(p);
	/** Look at these paths at once, those not known yet: the checks that follow find their answers. */
	const look = (wants: [path: string, want: Want][]): void => {
		if (!isAhead || !env.look) return;
		const asked = wants.filter(([p]) => !known(p));
		if (!asked.length || (asked.length === 1 && asked[0]![1] === "kind")) return;
		env.look(asked).forEach((s, i) => {
			seen.set(asked[i]![0], s);
			if (s.real !== undefined && s.text !== undefined) texts.set(s.real, s.text);
		});
	};
	/** The package.json files that scope() may look at from a directory. */
	const scopes = (dir: string): [string, Want][] => {
		const out: [string, Want][] = [];
		for (let d = dir; !pkgCache.get(path.join(d, "package.json")); d = path.dirname(d)) {
			out.push([path.join(d, "package.json"), "text"]);
			if (d === "/") break;
		}
		return out;
	};
	const pkgCache = new Map<string, any>();
	const readPackage = (dir: string): any => {
		const f = path.join(dir, "package.json");
		if (pkgCache.has(f)) return pkgCache.get(f);
		let j: any = null;
		if (kind(f) === "file") {
			try {
				j = JSON.parse(seen.get(f)?.text ?? env.readText(f));
			} catch {
				throw err("ERR_INVALID_PACKAGE_CONFIG", `Invalid package config ${f}.`);
			}
		}
		pkgCache.set(f, j);
		return j;
	};
	const scope = (file: string): Package | undefined => {
		for (let d = path.dirname(file); ; d = path.dirname(d)) {
			const json = readPackage(d);
			if (json) return { dir: d, json };
			if (d === "/") return undefined;
		}
	};
	const typeOf = (file: string) => scope(file)?.json.type;
	const realCache = new Map<string, string>();
	const realpath = (p: string): string => {
		let r = realCache.get(p);
		if (r === undefined) {
			r = hints.get(p)?.[1] ?? seen.get(p)?.real;
			if (r !== undefined) return realCache.set(p, r), r;
			try {
				r = env.realpath(p);
			} catch {
				r = p;
			}
			realCache.set(p, r);
		}
		return r;
	};

	const tryFile = (p: string) => (kind(p) === "file" ? p : undefined);
	const tryExts = (p: string): string | undefined => {
		if (/\.([cm]?js|json)$/.test(p)) look([[p, "file"], ...scopes(path.dirname(p))]);
		// A package's directory seldom has a file of its name next to it.
		else if (kinds.get(p) === "dir") look([[`${p}.js`, "kind"], [`${p}.json`, "kind"], [`${p}.node`, "kind"]]);
		else if (!known(p) || !known(`${p}.js`)) look([[p, "kind"], [`${p}.js`, "file"], ...scopes(path.dirname(p))]);
		if (tryFile(p)) return p;
		// The first there is: what comes after it is not looked at.
		const ext = EXTS.find((e) => tryFile(p + e));
		return ext && p + ext;
	};
	const tryDir = (dir: string): string | undefined => {
		if (kind(dir) !== "dir") return undefined;
		if (!pkgCache.get(path.join(dir, "package.json"))?.main) look([[path.join(dir, "package.json"), "text"], [path.join(dir, "index"), "kind"], [path.join(dir, "index.js"), "file"]]);
		const pkg = readPackage(dir);
		if (pkg && typeof pkg.main === "string" && pkg.main) {
			const m = path.resolve(dir, pkg.main);
			const r = tryExts(m) ?? tryExts(path.join(m, "index"));
			if (r) return r;
		}
		return tryExts(path.join(dir, "index"));
	};

	const target = (t: any, match: string | undefined, conds: string[]): string | null | undefined => {
		if (typeof t === "string") return match === undefined ? t : t.replaceAll("*", match);
		if (Array.isArray(t)) {
			for (const x of t) {
				const r = target(x, match, conds);
				if (r) return r;
			}
			return null;
		}
		if (t && typeof t === "object") {
			for (const k of Object.keys(t)) {
				if (k === "default" || conds.includes(k)) {
					const r = target(t[k], match, conds);
					if (r !== undefined && r !== null) return r;
				}
			}
			return null;
		}
		return null;
	};
	const fromMap = (map: any, sub: string, conds: string[]): string | null | undefined => {
		if (map && typeof map === "object" && !Array.isArray(map) && Object.hasOwn(map, sub) && !sub.includes("*")) return target(map[sub], undefined, conds);
		let best: string | undefined, bestMatch = "";
		for (const k of Object.keys(map ?? {})) {
			const star = k.indexOf("*");
			if (star < 0) continue;
			const pre = k.slice(0, star), post = k.slice(star + 1);
			if (sub.startsWith(pre) && sub.length >= k.length && sub.endsWith(post) && (!best || pre.length > best.indexOf("*"))) {
				best = k;
				bestMatch = sub.slice(pre.length, sub.length - post.length);
			}
		}
		return best ? target(map[best], bestMatch, conds) : undefined;
	};

	const notFound = (mode: Mode, request: string, fromFile: string, what: "module" | "package" = "module") =>
		mode === "require"
			? err("MODULE_NOT_FOUND", `Cannot find module '${request}'\nRequire stack:\n- ${fromFile}`, { requireStack: [fromFile] })
			: err("ERR_MODULE_NOT_FOUND", `Cannot find ${what} '${request}' imported from ${fromFile}`);

	/** A package's "exports" (or "main"-less subpath) to a file; undefined when the package has no "exports". */
	const viaExports = (pkgDir: string, pkg: any, sub: string, mode: Mode, fromFile: string): string | undefined => {
		const exp = pkg.exports;
		if (exp === undefined || exp === null) return undefined;
		const conds = CONDITIONS[mode];
		const isMap = typeof exp === "object" && !Array.isArray(exp) && Object.keys(exp).some((k) => k.startsWith("."));
		const t = isMap ? fromMap(exp, sub, conds) : sub === "." ? target(exp, undefined, conds) : undefined;
		if (!t) {
			const from = mode === "import" ? ` imported from ${fromFile}` : "";
			throw err("ERR_PACKAGE_PATH_NOT_EXPORTED", sub === "." ? `No "exports" main defined in ${pkgDir}/package.json${from}` : `Package subpath '${sub}' is not defined by "exports" in ${pkgDir}/package.json${from}`);
		}
		const f = path.resolve(pkgDir, t);
		look([[f, "file"], ...scopes(path.dirname(f))]);
		if (tryFile(f)) return f;
		if (mode === "import") throw notFound(mode, f, fromFile);
		return "";
	};

	const resolveImports = (request: string, fromDir: string, fromFile: string, mode: Mode): string | undefined => {
		for (let d = fromDir; ; d = path.dirname(d)) {
			const pkg = readPackage(d);
			if (pkg) {
				const t = pkg.imports ? fromMap(pkg.imports, request, CONDITIONS[mode]) : undefined;
				if (!t) {
					throw err("ERR_PACKAGE_IMPORT_NOT_DEFINED", `Package import specifier "${request}" is not defined in package ${d}/package.json imported from ${fromFile}`);
				}
				if (t.startsWith(".")) {
					const f = path.resolve(d, t);
					return mode === "import" ? tryFile(f) : tryExts(f);
				}
				return resolveBare(t, d, fromFile, mode);
			}
			if (d === "/") return undefined;
		}
	};

	const resolveBare = (request: string, fromDir: string, fromFile: string, mode: Mode): string | undefined => {
		const parts = request.split("/");
		const nameLen = request.startsWith("@") ? 2 : 1;
		const name = parts.slice(0, nameLen).join("/"), sub = "." + (parts.length > nameLen ? "/" + parts.slice(nameLen).join("/") : "");
		// A package refers to itself by its name when it has "exports".
		const self = scope(path.join(fromDir, "x"));
		if (self && self.json.name === name && self.json.exports != null) {
			const r = viaExports(self.dir, self.json, sub, mode, fromFile);
			if (r) return r;
		}
		const dirs: string[] = [];
		for (let d = fromDir; ; d = path.dirname(d)) {
			if (path.basename(d) !== "node_modules") dirs.push(path.join(d, "node_modules"));
			if (d === "/") break;
		}
		const np = mode === "require" ? env.nodePath?.() : undefined;
		if (np) dirs.push(...np.split(":").filter(Boolean));
		// Up to the first that is known to be there, most often the one that has it; few others are there at all.
		const there = dirs.findIndex((nm) => kinds.get(nm) === "dir");
		look(dirs.slice(0, there < 0 ? undefined : there + 1).flatMap((nm): [string, Want][] =>
			kinds.get(nm) === "dir" ? [[path.join(nm, name), "kind"], [path.join(nm, name, "package.json"), "text"]] : [[nm, "kind"]]));
		for (const nm of dirs) {
			if (kind(nm) !== "dir") continue;
			const pkgDir = path.join(nm, name);
			if (kind(pkgDir) === "dir") {
				const pkg = readPackage(pkgDir);
				if (pkg) {
					const r = viaExports(pkgDir, pkg, sub, mode, fromFile);
					if (r) return r;
					if (r === "") continue;
				}
				if (mode === "import") {
					// Without "exports": the subpath as a file, or the legacy "main".
					if (sub !== ".") {
						const f = path.join(nm, request);
						if (kind(f) === "dir") throw err("ERR_UNSUPPORTED_DIR_IMPORT", `Directory import '${f}' is not supported resolving ES modules imported from ${fromFile}`);
						if (kind(f) === "file") return f;
						throw notFound(mode, f, fromFile);
					}
					const main = pkg && typeof pkg.main === "string" && pkg.main ? path.resolve(pkgDir, pkg.main) : undefined;
					const r2 = (main && (tryExts(main) ?? tryExts(path.join(main, "index")))) ?? tryExts(path.join(pkgDir, "index"));
					if (r2) return r2;
					throw notFound(mode, path.join(pkgDir, "index.js"), fromFile);
				}
			}
			const base = path.join(nm, request);
			const r = (request.endsWith("/") ? undefined : tryExts(base)) ?? tryDir(base);
			if (r) return r;
		}
		return undefined;
	};

	return {
		kind, realpath, readPackage, scope, typeOf,
		prime(p, real) {
			kinds.set(p, "file");
			realCache.set(p, real);
		},
		looked: () => [...new Set([...[...kinds].filter(([, k]) => k).map(([p]) => p), ...realCache.keys()])],
		hint: (p, k, real) => void hints.set(p, [k, real]),
		forget: () => hints.clear(),
		ahead(on) {
			isAhead = on;
			seen.clear();
			texts.clear();
		},
		seenText: (real) => texts.get(real),
		resolve(request, fromDir, fromFile, mode) {
			let found: string | undefined;
			if (request.startsWith("#")) found = resolveImports(request, fromDir, fromFile, mode);
			else if (/^(\.{1,2}(\/|$)|\/)/.test(request)) {
				const base = path.resolve(fromDir, request);
				if (mode === "import") {
					if (!request.endsWith("/") && kind(base) === "file") found = base;
					else if (kind(base) === "dir") throw err("ERR_UNSUPPORTED_DIR_IMPORT", `Directory import '${base}' is not supported resolving ES modules imported from ${fromFile}`);
					else throw notFound(mode, base, fromFile);
				} else found = (request.endsWith("/") ? undefined : tryExts(base)) ?? tryDir(base);
			} else {
				found = resolveBare(request, fromDir, fromFile, mode);
				if (!found && mode === "import") throw notFound(mode, request.split("/").slice(0, request.startsWith("@") ? 2 : 1).join("/"), fromFile, "package");
			}
			if (!found) throw notFound(mode, request, fromFile);
			return realpath(found);
		},
	};
}
