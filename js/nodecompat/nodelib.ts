// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Node's own http and https (lib/_http_*.js, http.js, https.js) on the
// guest's network: the platform gives the sources of the Node it runs, and
// here they are compiled once more with `net` and `tls` being the guest's
// (net.ts, tls.ts). Everything else they require is the platform's own,
// internal modules and the HTTP parser (llhttp) included, so the behavior
// is Node's, details that packages depend on and all.

const { exec } = RegExp.prototype, { apply } = Reflect;
/** Whether an id matches, also while a program runs that has changed RegExp.prototype. It finds RegExp.$1 and the like empty. */
export const matches = (re: RegExp, id: string): boolean => {
	const found = apply(exec, re, [id]) !== null;
	apply(exec, /^/, [""]);
	return found;
};

/** What a platform that can run Node's own lib/ gives (worker-node.ts). */
export interface NodeLib {
	/** The source of a built-in module, as lib/ has it. */
	source(id: string): string;
	/** A module those sources require that is not the guest's: internal or public. */
	require(id: string): unknown;
	internalBinding(name: string): unknown;
	primordials: unknown;
	compile(code: string, params: string[], filename: string): Function;
	/** After lib/ has set Error.prepareStackTrace: where the engine's calls are not those that Node's would tell of. */
	stackTraces?(): void;
	/** Compile it now for the first compile() of the same. */
	ahead?(code: string, params: string[], filename: string): void;
}

/** The modules compiled from source. */
export const LIB_HTTP = ["_http_agent", "_http_client", "_http_common", "_http_incoming", "_http_outgoing", "_http_server", "http", "https"];

export function createNodeHttp(lib: NodeLib, guest: { net: () => unknown; tls: () => unknown; process: unknown }) {
	const cache = new Map<string, { exports: any }>();
	const load = (id: string): any => {
		let m = cache.get(id);
		if (m) return m.exports;
		m = { exports: {} };
		cache.set(id, m);
		// The file name is Node's: stack frames read "node:https:..", which agent-base looks for.
		const fn = lib.compile(lib.source(id), ["exports", "require", "module", "process", "internalBinding", "primordials"], `node:${id}`);
		fn(m.exports, require, m, guest.process, lib.internalBinding, lib.primordials);
		return m.exports;
	};
	// What http.js takes from the built-in undici (read by anything that lists http's exports, as an ESM import
	// does): the classes are the globals. Its other use, a proxy for fetch, has no dispatcher to set here.
	const undici = {
		get WebSocket() { return globalThis.WebSocket; },
		get CloseEvent() { return (globalThis as any).CloseEvent; },
		get MessageEvent() { return globalThis.MessageEvent; },
	};
	const require = (id: string): any => {
		if (id === "internal/deps/undici/undici") return undici;
		if (id === "net") return guest.net();
		if (id === "tls") return guest.tls();
		if (LIB_HTTP.includes(id)) return load(id);
		return lib.require(id);
	};
	return { http: () => load("http"), https: () => load("https"), load };
}
