// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The globals that browsers and Node both have (URL, Event, streams, Blob,
// MessageChannel, fetch's classes ...), Node's own instead of the browser's:
// lib's bootstrap scripts put them there, as they do in Node. What is made
// from here of the browser's must be taken from it as the module loads.

import type { Lib } from "./lib.ts";

const { WebSocket, WebAssembly } = globalThis as any;

/** In the script for windows and workers, a class of C++ that few programs use: not to start node.wasm for all. */
export const lazyGlobals = (source: string): string => {
	const out = source.replace("const { installObjectURLMethods, URLPattern } =", "const { installObjectURLMethods } =")
		.replace("exposeInterface(globalThis, 'URLPattern', URLPattern);", "exposeLazyInterfaces(globalThis, 'internal/url', ['URLPattern']);");
	if (out.match(/URLPattern/g)?.length !== 1) throw new Error("nodecompat: lib's globals are not as expected");
	return out;
};

export function exposeGlobals(lib: Lib): void {
	const g = globalThis as any;
	lib.require("internal/bootstrap/web/exposed-wildcard");
	lib.require("internal/bootstrap/web/exposed-window-or-worker");
	// undici's is on lib's own sockets, which are of no network here.
	Object.defineProperty(g, "WebSocket", { value: WebSocket, writable: true, enumerable: false, configurable: true });
	(lib.require("internal/util") as any).exposeLazyInterfaces(g, "internal/navigator", ["Navigator"]); // (as bootstrap/node.js)
	delete g.EventSource; // behind an option
}

/** WebAssembly's streaming functions, which take a Response of Node's: internalBinding("wasm_web_api"). */
export function wasmWebApi() {
	return {
		setImplementation(read: (state: object, source: unknown) => void) {
			const bytes = (source: unknown) => new Promise<Uint8Array>((resolve, reject) => {
				const parts: Uint8Array[] = [];
				read({
					setURL() {},
					push(chunk: ArrayBufferView | ArrayBuffer) {
						if (!ArrayBuffer.isView(chunk) && !(chunk instanceof ArrayBuffer)) throw Object.assign(new TypeError("chunk must be an ArrayBufferView or an ArrayBuffer"), { code: "ERR_INVALID_ARG_TYPE" });
						parts.push(ArrayBuffer.isView(chunk) ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength) : new Uint8Array(chunk));
					},
					finish() {
						const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
						let at = 0;
						for (const p of parts) (all.set(p, at), (at += p.length));
						resolve(all);
					},
					abort: reject,
				}, source);
			});
			const own = {
				async compileStreaming(source: unknown) {
					return WebAssembly.compile(await bytes(source));
				},
				async instantiateStreaming(source: unknown, imports?: object) {
					return WebAssembly.instantiate(await bytes(source), imports);
				},
			};
			for (const [name, value] of Object.entries(own)) Object.defineProperty(WebAssembly, name, { value, writable: true, enumerable: true, configurable: true });
		},
	};
}
