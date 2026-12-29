// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// What Node's module loaders get from C++ and what reaches files there
// (src/node_modules.cc; internalModuleStat and two more of src/node_file.cc),
// on the guest's files as modlook.ts sees them.

import type { Look, Package } from "./modlook.ts";
import type { NodeLib } from "./nodelib.ts";

export interface ModulesBindingDeps {
	lib: NodeLib;
	look: Look;
	path: typeof import("node:path").posix;
}

/** package.json as lib/internal/modules/package_json_reader.js takes it apart: name, main, type, imports, exports, its path. */
type Serialized = [string | undefined, string | undefined, string, unknown, unknown, string];

export function createModulesBinding(d: ModulesBindingDeps) {
	const { look, path } = d;
	const url = d.lib.require("internal/url") as { fileURLToPath(u: string): string };
	const { codes } = d.lib.require("internal/errors") as { codes: Record<string, new (...a: any[]) => Error> };

	const read = (p: string, context = ""): Package | undefined =>
		look.package(p, (why) => Object.assign(new Error(`${why} package config ${p}${context}.`), { code: "ERR_INVALID_PACKAGE_CONFIG" }));
	// An object is given as it is: lib/ would parse its text, but leaves alone what does not look like one.
	const map = (v: any) => (typeof v === "string" ? v : Array.isArray(v) ? JSON.stringify(v) : v && typeof v === "object" ? (Object.hasOwn(v, "0") ? JSON.stringify(v) : v) : undefined);
	const typeOf = (p: Package) => (p.type === "module" || p.type === "commonjs" ? p.type : "none");
	const serialize = (p: Package, file: string): Serialized => [p.name, typeof p.main === "string" ? p.main : undefined, typeOf(p), map(p.imports), map(p.exports), file];

	/** The nearest package.json above a path, and what it has. */
	function above(file: string): [Package, string] | undefined {
		// The root's own does not count, and nothing outside of a node_modules directory for what is in it.
		for (let dir = file.endsWith("/") ? path.resolve(file) : path.dirname(file); path.dirname(dir) !== dir && !dir.endsWith("/node_modules"); dir = path.dirname(dir)) {
			const p = read(`${dir}/package.json`);
			if (p) return [p, `${dir}/package.json`];
		}
		return undefined;
	}
	/** The same for a URL, with the root's; a string: where the search ended without one. */
	function scope(resolved: string): [Package, string] | string {
		for (let at = new URL("./package.json", resolved); ;) {
			const file = url.fileURLToPath(at.href);
			if (at.pathname.endsWith("/node_modules/package.json")) return file;
			const p = read(file);
			if (p) return [p, file];
			const last = at.pathname;
			at = new URL("../package.json", at);
			if (at.pathname === last) return url.fileURLToPath(at.href);
		}
	}

	const { setLazyPathHelpers, moduleFormats } = d.lib.internalBinding("modules") as Record<string, unknown>;
	const modules = {
		setLazyPathHelpers, moduleFormats,
		readPackageJSON(file: string, isESM?: boolean, base?: string, specifier?: string): Serialized | undefined {
			const p = read(file, isESM && base !== undefined && specifier !== undefined ? ` while importing "${specifier}" from ${url.fileURLToPath(base)}` : "");
			return p && serialize(p, file);
		},
		getNearestParentPackageJSON(file: string): Serialized | undefined {
			const found = above(file);
			return found && serialize(found[0], found[1]);
		},
		getNearestParentPackageJSONType(file: string): string | undefined {
			const found = above(file);
			return found && typeOf(found[0]);
		},
		getPackageScopeConfig(resolved: string): Serialized | string {
			const found = scope(resolved);
			return typeof found === "string" ? found : serialize(found[0], found[1]);
		},
		getPackageType(resolved: string): string | undefined {
			const found = scope(resolved);
			return typeof found === "string" || typeOf(found[0]) === "none" ? undefined : typeOf(found[0]);
		},
	};

	const fs = {
		internalModuleStat: (p: string): number => look.stat(p),
		/** Which of the names that "main" and its absence may mean there is: an index into resolve.js's legacyMainResolveExtensions. */
		legacyMainResolve(pkgPath: string, main: string | undefined, base: string | undefined): number {
			const index = ["index.js", "index.json", "index.node"];
			const names = (main ? ["", ".js", ".json", ".node", "/index.js", "/index.json", "/index.node"].map((e) => main + e) : []).concat(index);
			const files = names.map((n) => path.resolve(pkgPath, n));
			look.files(files);
			const at = files.findIndex((f) => look.stat(f) === 0);
			if (at >= 0) return main ? at : at + 7;
			if (base === undefined) throw new codes.ERR_INVALID_ARG_TYPE!("base", ["string", "URL"], base);
			throw Object.assign(new Error(`Cannot find package '${main ? path.resolve(pkgPath, main) : pkgPath}' imported from ${url.fileURLToPath(base)}`), { code: "ERR_MODULE_NOT_FOUND" });
		},
		/** 1: it starts as WebAssembly does. */
		getFormatOfExtensionlessFile: (p: string): number => (String(look.head(p)) === "0,97,115,109" ? 1 : 0),
	};
	return { modules, fs };
}
