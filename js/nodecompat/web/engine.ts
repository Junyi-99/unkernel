// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// What Node asks V8 for and a browser gives no name to, from what it does give.

const { eval: evaluate, Proxy: EngineProxy, Reflect, WeakMap, ArrayBuffer } = globalThis;

/** new Function() without the two lines that it puts before the code: errors tell the lines of the file. */
export const compileFunction = (params: string[], code: string, url?: string): Function =>
	evaluate(`(function(${params.join(",")}){${code}\n})${url ? `\n//# sourceURL=${url}` : ""}`);

const proxies = new WeakMap<object, [target: object | null, handler: object | null]>();
/** A proxy that the program made: its target and handler. */
export const proxyDetails = (v: object) => proxies.get(v);

/** From now on what `new Proxy()` makes is known as one (util.types.isProxy, util.inspect). */
export function watchProxies(): void {
	const add = (p: object, target: object, handler: object) => (proxies.set(p, [target, handler]), p);
	const { revocable } = EngineProxy;
	const Watched: ProxyConstructor = new EngineProxy(EngineProxy, {
		construct: (_, args, target): object => add(Reflect.construct(EngineProxy, args, target === Watched ? EngineProxy : target), args[0], args[1]),
	});
	const own = {
		revocable(target: object, handler: object) {
			const r = revocable(target, handler), { revoke } = r;
			add(r.proxy, target, handler);
			r.revoke = () => {
				proxies.set(r.proxy, [null, null]);
				revoke();
			};
			return r;
		},
	};
	Object.defineProperty(EngineProxy, "revocable", { value: own.revocable, writable: true, enumerable: false, configurable: true });
	(globalThis as any).Proxy = Watched;
}

/**
 * --expose-gc's gc(). Nothing makes a browser collect its garbage, but
 * buffers that are dropped as soon as they are made get it to, by their size.
 */
export function gc(options?: { execution?: string } | boolean): Promise<void> | undefined {
	for (let i = 0; i < 24; i++) new ArrayBuffer(16 << 20);
	return typeof options === "object" && options?.execution === "async" ? Promise.resolve() : undefined;
}

/** The global names that are JavaScript's own. */
export const INTRINSICS = `Object Function Array Number parseFloat parseInt Infinity NaN undefined Boolean String Symbol Date Promise RegExp Error AggregateError EvalError RangeError ReferenceError
SyntaxError TypeError URIError JSON Math Intl ArrayBuffer Atomics Uint8Array Int8Array Uint16Array Int16Array Uint32Array Int32Array Float16Array Float32Array Float64Array Uint8ClampedArray BigUint64Array
BigInt64Array DataView Map BigInt Set WeakMap WeakSet WeakRef Iterator Proxy Reflect FinalizationRegistry decodeURI decodeURIComponent encodeURI encodeURIComponent escape unescape eval isFinite isNaN
SharedArrayBuffer SuppressedError DisposableStack AsyncDisposableStack WebAssembly globalThis`.split(/\s+/);

/** The names of a browser's worker that Node has not: what tells packages that they run in a page. */
export function hideBrowser(): void {
	const g = globalThis as any;
	const nodes = new Set(["navigator", "console", "performance", "crypto", "fetch", "queueMicrotask", "structuredClone", "atob", "btoa", "setTimeout", "setInterval", "clearTimeout", "clearInterval"]);
	const language = new Set(INTRINSICS);
	for (const [name, d] of Object.entries(Object.getOwnPropertyDescriptors(g))) if (d.configurable && !nodes.has(name) && !language.has(name)) delete g[name];
	for (let p = Object.getPrototypeOf(g); p && p !== Object.prototype; p = Object.getPrototypeOf(p))
		for (const [name, d] of Object.entries(Object.getOwnPropertyDescriptors(p))) if (d.enumerable && d.configurable) Object.defineProperty(p, name, { enumerable: false });
}

export interface CallSite { functionName: string; scriptId: string; scriptName: string; lineNumber: number; columnNumber: number; column: number }
/** The calls that led here, innermost first and without those of this bundle. */
export function callSites(limit: number): CallSite[] {
	const { prepareStackTrace, stackTraceLimit } = Error as any;
	let sites: any[] = [];
	(Error as any).prepareStackTrace = (_: unknown, s: any[]) => (sites = s, "");
	(Error as any).stackTraceLimit = limit + 20;
	try {
		void new Error().stack;
	} finally {
		(Error as any).prepareStackTrace = prepareStackTrace;
		(Error as any).stackTraceLimit = stackTraceLimit;
	}
	return sites.map((s) => {
		const name = String(s.getScriptNameOrSourceURL() ?? ""), columnNumber = s.getColumnNumber() ?? 0;
		return { __proto__: null, functionName: s.getFunctionName() ?? "", scriptId: String(s.getScriptHash?.() ?? "0"), scriptName: name, lineNumber: s.getLineNumber() ?? 0, columnNumber, column: columnNumber } as any;
	}).filter((s) => s.scriptName && !/^(https?|blob):/.test(s.scriptName)).slice(0, limit);
}
