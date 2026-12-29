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

/** The names of a browser's worker that Node has not: what tells packages that they run in a page. */
export function hideBrowser(): void {
	const g = globalThis as any;
	const nodes = new Set(["navigator", "console", "performance", "crypto", "fetch", "queueMicrotask", "structuredClone", "atob", "btoa", "setTimeout", "setInterval", "clearTimeout", "clearInterval"]);
	for (const [name, d] of Object.entries(Object.getOwnPropertyDescriptors(g))) if (d.enumerable && d.configurable && !nodes.has(name)) delete g[name];
	for (let p = Object.getPrototypeOf(g); p && p !== Object.prototype; p = Object.getPrototypeOf(p))
		for (const [name, d] of Object.entries(Object.getOwnPropertyDescriptors(p))) if (d.enumerable && d.configurable) Object.defineProperty(p, name, { enumerable: false });
}
