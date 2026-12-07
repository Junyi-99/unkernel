// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Node's own lib/ where there is no Node: its modules compiled from source,
// with primordials built by lib's own per_context script, bindings.ts in
// place of the C++ ones, and this loader in place of the bootstrap's. So
// buffer, util, events, stream and the rest behave as the Node they are
// from. No Node or DOM APIs here.

import { createBindings, domainToASCII } from "./bindings.ts";

/**
 * The URL module keeps the platform's own classes, so that they are the
 * globals' as in Node (lib's would need the parser that is C++): added to
 * the end of its source, where its declarations can still be assigned.
 */
const PLATFORM_URL = `
;URL = globalThis.URL;
URLSearchParams = globalThis.URLSearchParams;
pathToFileURL = (file) => {
  let resolved = require('path').posix.resolve(file);
  if (file.endsWith('/') && !resolved.endsWith('/')) resolved += '/';
  const url = new URL('file://');
  url.pathname = resolved.replace(/[%\\\\\\n\\r\\t]/g, encodeURIComponent);
  return url;
};
Object.assign(module.exports, { URL, URLSearchParams, pathToFileURL, getURLOrigin: (u) => new URL(u).origin, domainToASCII: platformToASCII, domainToUnicode: (d) => d });
`;

/**
 * lib's Web Streams are the platform's own classes (as the globals are in
 * Node): a browser's Response and fetch take no others.
 */
const platformClasses = (...names: string[]): Record<string, unknown> => {
	const out: Record<string, unknown> = {};
	for (const name of names) {
		const c = (globalThis as any)[name];
		out[name] = c;
		out[`is${name}`] = (v: unknown) => v instanceof c;
	}
	return out;
};
/** What lib's adapters (Readable.fromWeb and its like) use of its own implementation, on the platform's reader. */
const readRequests = () => {
	const kChunk = Symbol("kChunk"), kClose = Symbol("kClose"), kError = Symbol("kError");
	return {
		kChunk, kClose, kError,
		readableStreamDefaultReaderRead(reader: ReadableStreamDefaultReader, request: any) {
			reader.read().then(({ done, value }) => (done ? request[kClose]() : request[kChunk](value)), (e) => request[kError](e));
		},
	};
};
const PLATFORM_MODULES: Record<string, () => unknown> = {
	"internal/webstreams/readablestream": () => ({
		...platformClasses("ReadableStream", "ReadableStreamDefaultReader", "ReadableStreamBYOBReader", "ReadableStreamBYOBRequest", "ReadableByteStreamController", "ReadableStreamDefaultController"),
		...readRequests(),
	}),
	"internal/webstreams/writablestream": () => platformClasses("WritableStream", "WritableStreamDefaultWriter", "WritableStreamDefaultController"),
	"internal/webstreams/transformstream": () => platformClasses("TransformStream", "TransformStreamDefaultController"),
	"internal/webstreams/queuingstrategies": () => platformClasses("ByteLengthQueuingStrategy", "CountQueuingStrategy"),
};

export interface LibDeps {
	/** The source of lib/<id>.js, or undefined. */
	source(id: string): string | undefined;
	/** Compile a function body; default: new Function. */
	compile?(code: string, params: string[], filename: string): Function;
	/** The program's process: lib reads env, platform and nextTick from it. */
	process: any;
}

export interface Lib {
	require(id: string): any;
	internalBinding(name: string): any;
	primordials: object;
}

export function createLib(d: LibDeps): Lib {
	const compile = d.compile ?? ((code: string, params: string[], filename: string) => new Function(...params, `${code}\n//# sourceURL=${filename}`));
	const primordials: any = {};
	const symbols = {};
	compile(d.source("internal/per_context/primordials")!, ["exports", "primordials", "privateSymbols", "perIsolateSymbols"], "node:internal/per_context/primordials")({}, primordials, symbols, symbols);

	const cache = new Map<string, { exports: any }>();
	const require = (id: string): any => {
		id = id.replace(/^node:/, "");
		let m = cache.get(id);
		if (m) return m.exports;
		// The bootstrap loader's own module: what others ask it for.
		if (id === "internal/bootstrap/realm") {
			return {
				internalBinding,
				BuiltinModule: {
					exists: (n: string) => d.source(n) !== undefined,
					canBeRequiredByUsers: (n: string) => !n.startsWith("internal/"),
					canBeRequiredWithoutScheme: (n: string) => !n.startsWith("internal/"),
					canBeRequiredByRealm: () => true,
					normalizeRequirableId: (n: string) => n.replace(/^node:/, ""),
					getCanBeRequiredByUsersWithoutSchemeList: () => [],
					getAllBuiltinModuleIds: () => [],
				},
			};
		}
		if (Object.hasOwn(PLATFORM_MODULES, id)) {
			m = { exports: PLATFORM_MODULES[id]!() };
			cache.set(id, m);
			return m.exports;
		}
		let code = d.source(id);
		if (code === undefined) throw Object.assign(new Error(`No such built-in module: ${id}`), { code: "ERR_UNKNOWN_BUILTIN_MODULE" });
		m = { exports: {} };
		cache.set(id, m);
		const given: Record<string, unknown> = { exports: m.exports, require, module: m, process: d.process, internalBinding, primordials };
		if (id === "internal/url") {
			code += PLATFORM_URL;
			given.platformToASCII = domainToASCII;
		}
		// A module that declares one of these itself gets no parameter of the name.
		const params = Object.keys(given).filter((n) => !new RegExp(`^(?:const|let)\\s*(?:\\{[^}]*\\b${n}\\b[^}]*\\}|${n}\\b)\\s*=`, "m").test(code));
		try {
			compile(code, params, `node:${id}`)(...params.map((n) => given[n]));
		} catch (e) {
			cache.delete(id);
			throw e;
		}
		return m.exports;
	};
	const internalBinding = createBindings(require);
	// As the bootstrap does: NODE_DEBUG, which util.debuglog() reads.
	require("internal/util/debuglog").initializeDebugEnv(d.process.env.NODE_DEBUG);
	return { require, internalBinding, primordials };
}
