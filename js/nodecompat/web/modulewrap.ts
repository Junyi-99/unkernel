// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// internalBinding('module_wrap') where the engine's own ES modules cannot be
// used: a module's source is a generator function (rewrite.ts), and what V8
// does with one, linking and evaluation as ECMAScript has them (Cyclic Module
// Records), is done here. For lib/internal/modules/esm and node:vm's modules,
// as src/module_wrap.cc has it.

import type { Rewritten } from "./cache.ts";
import { compileFunction } from "./engine.ts";
import { shifted } from "./stack.ts";
import { arrow, firstAwait, rewrite, syntaxErrors, ticking, typeofs, type Parse } from "./rewrite.ts";
import { interruptible, keepSource, Limit, limited, magic, sourceURL, tick, type Context, type Scripts } from "./script.ts";

const { Proxy: EngineProxy, Reflect } = globalThis;
const { defineProperty } = Object;

const UNLINKED = 0, LINKING = 1, LINKED = 2, EVALUATING = 3, EVALUATED = 4, ERRORED = 5;
const SOURCE = 1, EVALUATION = 2;

type Getter = () => unknown;
interface Capability { promise: Promise<unknown>; resolve(v?: unknown): void; reject(e: unknown): void; state: "pending" | "fulfilled" | "rejected"; error?: unknown }
interface Module {
	wrap: any;
	url: string;
	text: string;
	made?: Rewritten;
	/** Of a synthetic one: what sets its exports. */
	steps?: Function;
	/** Its own exports. */
	local: Map<string, Getter>;
	/** The modules of its requests. */
	linked?: Module[];
	scope: object;
	body?: Generator | AsyncGenerator;
	/** Its body is entered when it is evaluated, not when it is linked. */
	later?: boolean;
	create?: () => Generator | AsyncGenerator;
	/** The same with checks of the time in its loops. */
	timed?(): () => Generator | AsyncGenerator;
	namespace?: object;
	source?: object;
	status: number;
	error?: { value: unknown };
	index: number;
	low: number;
	root?: Module;
	capability?: Capability;
	/** Since when it waits for a top-level await, its own or of one that it imports. */
	order?: number;
	waiting: boolean;
	parents: Module[];
	pending: number;
}

/** The state of promises of ours, which only the engine knows of others. */
const promises = new WeakMap<object, Capability>();
/** As util.getPromiseDetails(), of those. */
export function promiseDetails(p: object): [state: number, result: unknown] | undefined {
	const c = promises.get(p);
	return c && [["pending", "fulfilled", "rejected"].indexOf(c.state), c.error];
}

const namespaces = new WeakSet<object>();
export const isNamespace = (o: unknown): boolean => typeof o === "object" && o !== null && namespaces.has(o);
const noop = () => {};
/** What a module threw. */
class Thrown {
	readonly value: unknown;
	constructor(value: unknown) {
		this.value = value;
	}
}

function capability(): Capability {
	const c = { state: "pending" } as Capability;
	c.promise = new Promise((resolve, reject) => {
		c.resolve = (v) => {
			c.state = "fulfilled";
			resolve(v);
		};
		c.reject = (e) => {
			c.state = "rejected";
			c.error = e;
			reject(e);
		};
	});
	promises.set(c.promise, c);
	return c;
}

/** A module's namespace object: its names are there from the start, its values as they are when they are read. */
function namespaceOf(names: string[], get: (name: string) => Getter | undefined): object {
	const target = Object.create(null), getters = new Map<PropertyKey, Getter>();
	for (const name of names.sort()) {
		const g = get(name);
		if (!g) continue;
		getters.set(name, g);
		defineProperty(target, name, { value: undefined, writable: true, enumerable: true, configurable: false });
	}
	defineProperty(target, Symbol.toStringTag, { value: "Module", writable: false, enumerable: false, configurable: false });
	Object.preventExtensions(target);
	const descriptor = (n: PropertyKey): PropertyDescriptor | undefined => {
		const g = getters.get(n);
		return g ? { value: g(), writable: true, enumerable: true, configurable: false } : Reflect.getOwnPropertyDescriptor(target, n);
	};
	const ns = new EngineProxy(target, {
		get: (_, n) => {
			const g = getters.get(n);
			return g ? g() : target[n];
		},
		getOwnPropertyDescriptor: (_, n) => descriptor(n),
		set: () => false,
		defineProperty(_, n, wanted) {
			const own = descriptor(n);
			return !!own && !wanted.configurable && wanted.enumerable !== !own.enumerable && !wanted.get && !wanted.set && wanted.writable !== !own.writable && (!("value" in wanted) || Object.is(wanted.value, own.value));
		},
	});
	namespaces.add(ns);
	return ns;
}

export interface ModuleWrapDeps {
	parse: Parse;
	require(id: string): any;
	privateSymbols: Record<string, symbol>;
	symbols: Record<string, symbol>;
	scripts: Scripts;
	memo<T>(key: string, make: () => T): T;
}

export function createModuleWrap(d: ModuleWrapDeps) {
	const { scripts } = d, { setPrivate } = scripts;
	const { host_defined_option_symbol: kId, arrow_message_private_symbol: kArrow } = d.privateSymbols as { host_defined_option_symbol: symbol; arrow_message_private_symbol: symbol };
	const coded = (code: string, message: string, Base: ErrorConstructor = Error): Error => Object.assign(new Base(message), { code });
	let initializeMeta: ((id: symbol, meta: object, wrap: object) => void) | undefined;

	// -- linking ----------------------------------------------------------------------
	const AMBIGUOUS = Symbol("ambiguous");
	/** ResolveExport(). */
	function resolve(m: Module, name: string, seen: [Module, string][] = []): { m: Module; get: Getter; key: unknown } | undefined | typeof AMBIGUOUS {
		if (seen.some(([a, b]) => a === m && b === name)) return undefined;
		seen.push([m, name]);
		const local = m.local.get(name);
		if (local) return { m, get: local, key: name };
		const via = m.made?.indirect.find(([n]) => n === name)?.[1];
		if (via) {
			const from = m.linked![via[2]]!;
			return via[1] === "*" ? { m: from, get: () => namespace(from), key: AMBIGUOUS } : resolve(from, via[1], seen);
		}
		// `export { x }` of what is imported is that module's.
		if (name === "default") return undefined;
		let found: ReturnType<typeof resolve>;
		for (const [, request] of m.made?.stars ?? []) {
			const r = resolve(m.linked![request]!, name, seen);
			if (r === AMBIGUOUS) return r;
			if (!r) continue;
			if (!found) found = r;
			else if ((found as typeof r).m !== r.m || (found as typeof r).key !== r.key) return AMBIGUOUS;
		}
		return found;
	}
	function names(m: Module, seen = new Set<Module>()): string[] {
		if (seen.has(m)) return [];
		seen.add(m);
		const all = new Set([...m.local.keys(), ...m.made?.indirect.map(([n]) => n) ?? []]);
		for (const [, request] of m.made?.stars ?? []) for (const n of names(m.linked![request]!, seen)) if (n !== "default") all.add(n);
		return [...all];
	}
	function namespace(m: Module): object {
		return m.namespace ??= namespaceOf(names(m), (name) => {
			const r = resolve(m, name);
			return r && r !== AMBIGUOUS ? r.get : undefined;
		});
	}
	/** A SyntaxError of linking, with the line of the import. */
	function linkError(m: Module, message: string, at: number, length: number): Error {
		const e = new SyntaxError(message);
		const line = m.text.slice(0, at).split("\n");
		setPrivate(e, kArrow, arrow(m.url, m.text, line.length, line.at(-1)!.length, length));
		return e;
	}
	function find(m: Module, request: number, name: string, at: number): Getter {
		const from = m.linked![request]!, r = resolve(from, name), { specifier } = m.made!.requests[request]!;
		if (r && r !== AMBIGUOUS) return r.get;
		const length = /^[$\w]+/.exec(m.text.slice(at))?.[0].length ?? 1;
		if (r === AMBIGUOUS) throw linkError(m, `The requested module '${specifier}' contains conflicting star exports for name '${name}' with the previous requested module '${from.made!.requests[from.made!.stars.filter(([, i]) => resolve(from.linked![i]!, name)).at(-1)![1]]!.specifier}'`, at, length);
		throw linkError(m, `The requested module '${specifier}' does not provide an export named '${name}'`, at, length);
	}
	/** Whether one of the modules that `m` imports, or that those do, is `to`. */
	const reaches = (m: Module, to: Module, seen = new Set<Module>()): boolean => evaluationDeps(m).some((x) => x === to || (!seen.has(x) && (seen.add(x), reaches(x, to, seen))));
	function link(root: Module): void {
		// Those that are not linked yet, each after what it imports.
		const all: Module[] = [], seen = new Set<Module>();
		const visit = (m: Module): void => {
			if (seen.has(m) || m.status !== UNLINKED) return;
			seen.add(m);
			if (!m.linked && !m.made?.requests.length) m.linked = [];
			if (!m.linked) throw coded("ERR_VM_MODULE_LINK_FAILURE", m === root ? "module is not linked" : `request for '${m.made!.requests[0]?.specifier}' can not be resolved on module '${m.url}' that is not linked`);
			m.status = LINKING;
			for (const to of evaluationDeps(m)) visit(to);
			all.push(m);
		};
		try {
			visit(root);
			// A generator that awaits cannot go on at once after a stop. One that is not in a cycle needs none: nobody asks for its functions before it runs.
			for (const m of all) if (awaits(m) && !m.body && !reaches(m, m)) m.later = true;
			for (const m of all) if (!m.body && m.create && !m.later) {
				const { create } = m; // (called without an object: a module has no `this`)
				m.body = create();
				// To the `yield` at once, for one that awaits too: its exports are known, and its functions there.
				void m.body.next();
			}
			for (const m of all) {
				for (const [, [, imported, request, at]] of m.made?.indirect ?? []) if (imported !== "*") find(m, request, imported, at);
				for (const { names, request } of m.made?.imports ?? []) for (const [local, imported, at] of names) {
					const from = m.linked![request]!;
					if (m.made!.requests[request]!.source) {
						if (!from.source) throw noSource(from);
						defineProperty(m.scope, local, { value: from.source, configurable: true });
					} else defineProperty(m.scope, local, { get: imported === "*" ? () => namespace(from) : find(m, request, imported, at), configurable: true });
				}
			}
		} catch (e) {
			for (const m of seen) m.status = UNLINKED;
			throw e;
		}
		for (const m of all) {
			m.status = LINKED;
			if (m.url.startsWith("file:") && !awaits(m)) m.text = "";
		}
	}
	const noSource = (m: Module) => coded("ERR_SOURCE_PHASE_NOT_DEFINED", `Source phase import object is not defined for module '${m.url}'`, SyntaxError);

	// -- evaluation (ECMAScript's Evaluate(), InnerModuleEvaluation() and what follows an await) ---
	let orders = 0;
	const evaluationDeps = (m: Module) => m.linked!.filter((_, i) => !m.made?.requests[i]?.source);
	const awaits = (m: Module) => !!m.made?.async;
	const isAsync = (m: Module, seen = new Set<Module>()): boolean => !seen.has(m) && (seen.add(m), awaits(m) || evaluationDeps(m).some((x) => isAsync(x, seen)));

	function execute(m: Module): void {
		if (m.steps) {
			const steps = m.steps;
			m.steps = noop;
			Reflect.apply(steps, m.wrap, []);
		} else (m.body as Generator).next();
	}
	function inner(m: Module, stack: Module[], index: number): number {
		if (m.status >= EVALUATED) {
			if (m.error) throw new Thrown(m.error.value);
			return index;
		}
		if (m.status === EVALUATING) return index;
		m.status = EVALUATING;
		m.index = m.low = index++;
		m.pending = 0;
		stack.push(m);
		for (let r of evaluationDeps(m)) {
			index = inner(r, stack, index);
			if (r.status === EVALUATING) m.low = Math.min(m.low, r.low);
			else {
				r = r.root!;
				if (r.error) throw new Thrown(r.error.value);
			}
			if (r.waiting) {
				m.pending++;
				r.parents.push(m);
			}
		}
		if (m.pending || awaits(m)) {
			m.waiting = true;
			m.order = orders++;
			if (!m.pending) executeAsync(m);
		} else {
			try {
				execute(m);
			} catch (e) {
				throw new Thrown(e);
			}
		}
		if (m.low === m.index) for (let last; last !== m; ) {
			last = stack.pop()!;
			last.status = EVALUATED;
			last.root = m;
		}
		return index;
	}
	function executeAsync(m: Module): void {
		if (m.later) {
			const { create } = m;
			m.body = create!();
		}
		(m.body as AsyncGenerator).next().then(() => fulfilled(m), (e: unknown) => rejected(m, { value: e }));
	}
	function ready(m: Module, list: Module[]): void {
		for (const p of m.parents) if (!list.includes(p) && !p.root?.error) {
			if (--p.pending) continue;
			list.push(p);
			if (!awaits(p)) ready(p, list);
		}
	}
	function fulfilled(m: Module): void {
		if (m.error) return;
		m.waiting = false;
		m.capability?.resolve();
		const list: Module[] = [];
		ready(m, list);
		for (const p of list.sort((a, b) => a.order! - b.order!)) {
			if (p.error) continue;
			if (awaits(p)) executeAsync(p);
			else {
				try {
					execute(p);
				} catch (e) {
					rejected(p, { value: e });
					continue;
				}
				p.waiting = false;
				p.capability?.resolve();
			}
		}
	}
	function rejected(m: Module, error: { value: unknown }): void {
		if (m.error) return;
		m.error = error;
		m.status = ERRORED;
		m.waiting = false;
		for (const p of m.parents) rejected(p, error);
		m.capability?.reject(error.value);
	}
	function evaluate(m: Module): Capability {
		if (m.status >= EVALUATED && m.root) m = m.root;
		if (m.capability) return m.capability;
		const c = m.capability = capability(), stack: Module[] = [];
		try {
			inner(m, stack, 0);
			if (!m.waiting) c.resolve();
		} catch (thrown) {
			const error = thrown instanceof Thrown ? thrown : new Thrown(thrown);
			for (const x of stack) {
				x.status = ERRORED;
				x.error = error;
				x.root = x;
			}
			if (!stack.length) m.capability = undefined;
			c.reject(error.value);
		}
		return c;
	}

	// -- what C++ has -----------------------------------------------------------------
	const blank = (wrap: any, url: string, text: string): Module => ({ wrap, url, text, local: new Map(), scope: Object.create(null), status: UNLINKED, index: 0, low: 0, waiting: false, parents: [], pending: 0 });

	class ModuleWrap {
		#m: Module;
		declare url: string;
		declare synthetic: boolean;
		declare hasTopLevelAwait: boolean;
		declare sourceURL: string | undefined;
		declare sourceMapURL: string | undefined;
		constructor(url: string, sandbox: object | undefined, source: string | string[], line: any, column?: any, option?: symbol | ArrayBufferView) {
			const context = sandbox && scripts.contextOf(sandbox);
			if (typeof source !== "string") {
				const m = this.#m = blank(this, url, "");
				m.steps = line;
				m.linked = [];
				for (const name of source) values.set(m, (values.get(m) ?? new Map()).set(name, undefined));
				for (const name of source) m.local.set(name, () => values.get(m)!.get(name));
			} else {
				const id = typeof option === "symbol" ? option : Symbol(url);
				setPrivate(this, kId, id);
				const text = "\n".repeat(Math.max(0, line)) + " ".repeat(Math.max(0, column)) + source;
				const m = this.#m = blank(this, url, text);
				if (option && typeof option === "object" && !same(option, source)) throw coded("ERR_VM_MODULE_CACHED_DATA_REJECTED", "cachedData buffer was rejected");
				let made: Rewritten;
				try {
					made = m.made = d.memo(`${url}\n${text}`, () => rewrite(sourceURL(url), text, d.parse, true));
				} catch (e: any) {
					const at = syntaxErrors.get(e);
					if (at) setPrivate(e, kArrow, arrow(url, text, at.line, at.column, at.length));
					throw e;
				}
				if (!url.startsWith("file:")) keepSource(sourceURL(url), text);
				let meta: object | undefined;
				const metaOf = () => {
					if (!meta) initializeMeta?.(id, (meta = Object.create(null) as object), this);
					return meta;
				};
				const own = new Map<string, Getter>();
				for (const name of made.exports) m.local.set(name, () => {
					const get = own.get(name);
					if (!get) throw new ReferenceError(`Cannot access '${name}' before initialization`);
					return get();
				});
				const create = (made: Rewritten) => compile(made, context, url, text)(m.scope, (list: [string, Getter][]) => {
					for (const [name, get] of list) own.set(name, get);
					return !m.later;
				}, metaOf, scripts.importer(id, url), tick);
				m.create = create(made);
				m.timed = () => create(rewrite(sourceURL(url), ticking(text, d.parse), d.parse, true));
				this.hasTopLevelAwait = made.async;
				this.sourceURL = magic(source, "sourceURL", d.parse);
				this.sourceMapURL = magic(source, "sourceMappingURL", d.parse);
			}
			this.synthetic = typeof source !== "string";
			this.url = url;
			if (this.synthetic && column && typeof column === "object") (this as any)[d.symbols.imported_cjs_symbol!] = column;
		}
		getModuleRequests(): object[] {
			return (this.#m.made?.requests ?? []).map(({ specifier, attributes, source }) => Object.freeze({
				__proto__: null, specifier, attributes: Object.freeze(Object.assign(Object.create(null), Object.fromEntries(attributes))), phase: source ? SOURCE : EVALUATION,
			}));
		}
		link(wraps: ModuleWrap[]): void {
			// (rewrite.ts has one request for all that are the same.)
			const seen = new Map<string, number>();
			this.#m.made?.requests.forEach(({ specifier, attributes }, i) => {
				const key = `ModuleCacheKey("${specifier}"${attributes.length ? `, {${attributes.map((a) => a.join(": ")).join(", ")}}` : ""})`, first = seen.get(key);
				if (first === undefined) seen.set(key, i);
				else if (wraps[first] !== wraps[i]) throw coded("ERR_MODULE_LINK_MISMATCH", `Module request '${key}' at index ${i} must be linked to the same module requested at index ${first}`);
			});
			this.#m.linked = Array.from(wraps, (w) => w.#m);
		}
		instantiate(): void {
			const m = this.#m;
			if (!m.linked) throw coded("ERR_VM_MODULE_LINK_FAILURE", "module is not linked");
			if (m.status === UNLINKED) link(m);
		}
		evaluate(ms: number, sigint: boolean): Promise<unknown> {
			const m = this.#m;
			if (sigint) return interruptible(() => this.evaluate(ms, false), scripts.interrupted);
			if (ms !== -1) {
				if (m.status === LINKED && m.timed) {
					m.create = m.timed();
					const { create } = m;
					if (!m.later) void (m.body = create()).next();
				}
				return limited(ms, () => {
					const c = evaluate(m);
					if (c.error instanceof Limit) {
						c.promise.catch(noop);
						throw c.error;
					}
					return c.promise;
				}, scripts.timeout);
			}
			return evaluate(this.#m).promise;
		}
		evaluateSync(): object {
			const c = evaluate(this.#m);
			throwIfPromiseRejected(c.promise);
			return namespace(this.#m);
		}
		setExport(name: string, value: unknown): void {
			const own = values.get(this.#m);
			if (!own?.has(name)) throw new ReferenceError(`Export '${name}' is not defined in module`);
			own.set(name, value);
		}
		setModuleSourceObject(o: object): void {
			this.#m.source = o;
		}
		getModuleSourceObject(): object {
			if (!this.#m.source) throw noSource(this.#m);
			return this.#m.source;
		}
		createCachedData(): Uint8Array {
			return dataOf(this.#m.text);
		}
		getNamespace(): object {
			if (this.#m.status < LINKED) throw coded("ERR_MODULE_NOT_INSTANTIATED", "Module is not instantiated");
			return namespace(this.#m);
		}
		getStatus(): number {
			return this.#m.error ? ERRORED : this.#m.status;
		}
		getError(): unknown {
			return this.#m.error?.value;
		}
		get hasAsyncGraph(): boolean {
			if (this.#m.status < LINKED) throw coded("ERR_MODULE_NOT_INSTANTIATED", "Module is not instantiated");
			return isAsync(this.#m);
		}
		/** What `require()` gives of a module with a default export: its namespace, and __esModule. */
		static facade(wrap: ModuleWrap): object {
			const m = wrap.#m;
			return namespaceOf([...new Set([...names(m), "__esModule"])], (name) => {
				if (name === "__esModule") return () => true;
				const r = resolve(m, name);
				return r && r !== AMBIGUOUS ? r.get : undefined;
			});
		}
		/** Those of its graph whose top-level await is not over. */
		static unsettled(wrap: ModuleWrap): Module[] {
			const all = new Set<Module>();
			const visit = (m: Module): void => {
				if (all.has(m)) return;
				all.add(m);
				if (m.linked) evaluationDeps(m).forEach(visit);
			};
			visit(wrap.#m);
			return [...all].filter((m) => m.waiting && !m.pending && awaits(m));
		}
	}
	const { facade, unsettled } = ModuleWrap;
	delete (ModuleWrap as any).facade;
	delete (ModuleWrap as any).unsettled;
	/** The exports of the synthetic ones. */
	const values = new WeakMap<Module, Map<string, unknown>>();
	const dataOf = (text: string): Uint8Array => d.require("buffer").Buffer.from(`${text.length}:${d.require("zlib").crc32(text)}`.padEnd(64));
	const same = (data: ArrayBufferView, text: string): boolean => dataOf(text).every((b, i) => b === new Uint8Array(data.buffer, data.byteOffset, data.byteLength)[i]);

	const PARAMS = ["__kw_scope", "__kw_export", "__kw_meta", "__kw_import", "__kw_tick"];
	function compile(made: Rewritten, context: Context | undefined, url: string, text: string): Function {
		shifted(sourceURL(url), `(function(${PARAMS}){`.length + made.lead + (context ? "__kw_g,__kw_s,with(__kw_g)with(__kw_s)".length : 0));
		if (!context) return compileFunction(PARAMS, made.body);
		const names = scripts.scope(context, { run: { state: 2 }, strict: true, typeofs: typeofs(text), inner: ["eval"], evals: false, begin: noop });
		const makes = compileFunction(["__kw_g", "__kw_s", ...PARAMS], `with(__kw_g)with(__kw_s)${made.body}`);
		return (...a: unknown[]) => makes(context.global, names, ...a);
	}

	function throwIfPromiseRejected(p: Promise<unknown>): void {
		const c = promises.get(p);
		if (c?.state !== "rejected") return;
		p.catch(noop); // (it is told here)
		throw c.error;
	}

	return {
		/** Where the entry point (or what it imports) waits for what does not come, as Node shows it. */
		unsettled: (wrap: unknown): string[] => (wrap instanceof ModuleWrap ? unsettled(wrap) : []).map((m) => {
			const at = firstAwait(m.text, d.parse);
			return at ? arrow(m.url, m.text, at.line, at.column) : m.url;
		}),
		binding: {
			ModuleWrap, throwIfPromiseRejected,
			kUninstantiated: UNLINKED, kInstantiating: LINKING, kInstantiated: LINKED, kEvaluating: EVALUATING, kEvaluated: EVALUATED, kErrored: ERRORED, kSourcePhase: SOURCE, kEvaluationPhase: EVALUATION,
			setImportModuleDynamicallyCallback: scripts.setImportCallback,
			setInitializeImportMetaObjectCallback: (f: typeof initializeMeta) => void (initializeMeta = f),
			createRequiredModuleFacade: facade,
		},
	};
}
