// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Node's own lib/ where there is no Node: its modules compiled from source,
// with primordials built by lib's own per_context script, bindings.ts in
// place of the C++ ones, and this loader in place of the bootstrap's. So
// buffer, util, events, stream and the rest behave as the Node they are
// from. No Node or DOM APIs here.

import { createBindings, domainToASCII } from "./bindings.ts";
import { steppedTimers, type Loop } from "./loop.ts";
import { compileFunction } from "./engine.ts";
import { lazyGlobals } from "./globals.ts";
import { createMessaging, type Messaging } from "./messaging.ts";
import type { Native, NativeDeps } from "./native/glue.ts";

/** Not one of lib's: the table of options, from C++ (bundle-lib.ts). */
export const OPTIONS = "internal/nodecompat/options";
/** What --help says of each. */
export const HELP = "internal/nodecompat/help";
/** And, as JSON, the constants in its bindings by the binding's name. */
export const CONSTANTS = "internal/nodecompat/constants";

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
/**
 * What Node's web streams tell of themselves under shared symbols, on the
 * platform's, which keep their state private: lib's finished() and
 * isReadable(), and the packages that call them (undici's fetch drops a body
 * without). Seen through the readers and writers taken from JavaScript: a
 * stream the platform reads itself stays "readable" here.
 */
function observeStreams(): void {
	const g = globalThis as any;
	const marker = Symbol.for("nodejs.webstream.isClosedPromise");
	if (!g.ReadableStream || marker in g.ReadableStream.prototype) return;
	const states = new WeakMap<object, { promise: Promise<void>; resolve: () => void; reject: (e: unknown) => void; closed: boolean; errored: boolean; disturbed: boolean }>();
	const state = (stream: object) => {
		let s = states.get(stream);
		if (!s) {
			let resolve!: () => void, reject!: (e: unknown) => void;
			const promise = new Promise<void>((a, b) => ((resolve = a), (reject = b)));
			promise.catch(() => {});
			states.set(stream, (s = { promise, resolve, reject, closed: false, errored: false, disturbed: false }));
		}
		return s;
	};
	const done = (stream: object) => {
		const s = state(stream);
		s.closed = true;
		s.resolve();
	};
	const failed = (stream: object, e: unknown) => {
		const s = state(stream);
		s.errored = true;
		s.reject(e);
	};
	const wrap = (proto: any, name: PropertyKey, make: (original: any) => any) => {
		const original = proto?.[name];
		if (original) Object.defineProperty(proto, name, { configurable: true, writable: true, value: make(original) });
	};
	/** A reader's or writer's `closed`, but not its rejection for being released. */
	const follow = (stream: object, lock: any) => {
		let released = false;
		const release = lock.releaseLock;
		lock.releaseLock = function () {
			released = true;
			return release.call(this);
		};
		lock.closed.then(() => done(stream), (e: unknown) => released || failed(stream, e));
		return lock;
	};
	const readable = g.ReadableStream.prototype;
	wrap(readable, "getReader", (original) => function (this: object, ...args: unknown[]) {
		const stream = this;
		const reader = follow(stream, original.apply(stream, args));
		const read = reader.read;
		reader.read = function (...a: unknown[]) {
			state(stream).disturbed = true;
			return read.apply(this, a);
		};
		return reader;
	});
	for (const name of ["pipeTo", "pipeThrough"])
		wrap(readable, name, (original) => function (this: object, ...args: any[]) {
			state(this).disturbed = true;
			const result = original.apply(this, args);
			if (name === "pipeTo") result.then(() => done(this), (e: unknown) => failed(this, e));
			return result;
		});
	wrap(readable, "cancel", (original) => function (this: object, ...args: unknown[]) {
		state(this).disturbed = true;
		return original.apply(this, args).then(() => done(this));
	});
	const values = readable.values;
	if (values) {
		const observed = function (this: object, ...args: unknown[]) {
			const stream = this;
			const iterator = values.apply(stream, args);
			const next = iterator.next;
			iterator.next = function () {
				state(stream).disturbed = true;
				return next.call(this).then((r: IteratorResult<unknown>) => (r.done && done(stream), r), (e: unknown) => {
					failed(stream, e);
					throw e;
				});
			};
			return iterator;
		};
		for (const name of ["values", Symbol.asyncIterator]) wrap(readable, name, () => observed);
	}
	const writable = g.WritableStream?.prototype;
	wrap(writable, "getWriter", (original) => function (this: object) {
		return follow(this, original.call(this));
	});
	const getters: [any, string, (s: ReturnType<typeof state>) => unknown][] = [
		[readable, "nodejs.stream.readable", (s) => !s.closed && !s.errored],
		[readable, "nodejs.stream.errored", (s) => s.errored],
		[readable, "nodejs.stream.disturbed", (s) => s.disturbed],
		[writable, "nodejs.stream.writable", (s) => !s.closed && !s.errored],
		[writable, "nodejs.stream.errored", (s) => s.errored],
	];
	for (const [proto, name, get] of getters)
		if (proto) Object.defineProperty(proto, Symbol.for(name), { configurable: true, get(this: object) { return get(state(this)); } });
	for (const proto of [readable, writable])
		if (proto) Object.defineProperty(proto, marker, { configurable: true, get(this: object) { return { promise: state(this).promise }; } });
}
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
		// For stream/web's ReadableStreamTee (a Response's clone in a package's own undici). The platform's tee
		// copies a byte stream's chunks itself; those of another stream are shared by both branches.
		readableStreamTee: (stream: ReadableStream) => stream.tee(),
		readableStreamCancel: (stream: ReadableStream, reason: unknown) => stream.cancel(reason),
		isReadableStream: (value: unknown) => value instanceof globalThis.ReadableStream,
	}),
	"internal/webstreams/writablestream": () => ({
		...platformClasses("WritableStream", "WritableStreamDefaultWriter", "WritableStreamDefaultController"),
		isWritableStream: (value: unknown) => value instanceof globalThis.WritableStream,
	}),
	"internal/webstreams/transformstream": () => platformClasses("TransformStream", "TransformStreamDefaultController"),
	"internal/webstreams/queuingstrategies": () => platformClasses("ByteLengthQueuingStrategy", "CountQueuingStrategy"),
};

/** In Node's own URL module, whose parser is node.wasm's: a class of C++ that few programs use is not to start that for all. */
const lazyPattern = (source: string): string => {
	const out = source.replace("const { URLPattern } = internalBinding('url_pattern');", "").replace(/(module\.exports = \{[^}]*?)\n  URLPattern,/, "$1\n  get URLPattern() { return internalBinding('url_pattern').URLPattern; },");
	if (out.match(/URLPattern/g)?.length !== 2) throw new Error("nodecompat: internal/url is not as expected");
	return out;
};

export interface LibDeps {
	/** The source of lib/<id>.js, or undefined. */
	source(id: string): string | undefined;
	/** Whether there is a lib/<id>.js, without getting it. */
	exists(id: string): boolean;
	/** Compile a function body; default: new Function. */
	compile?(code: string, params: string[], filename: string): Function;
	/** import(), for node:test's files and reporters. ES modules are esm.ts's here, not those of lib's loader. */
	importModule?(specifier: string, parentURL: string): Promise<unknown>;
	/** Node's C++ (native/glue.ts), for the bindings of its names: made by the first use of one. */
	native?: { names: readonly string[]; create(d: Pick<NativeDeps, "require" | "internalBinding" | "value">): Native };
	/** With `native`: for the ports of worker_threads (messaging.ts). */
	loop?: Loop;
	/** The program's name for what threads share by name. */
	scope?(): string;
	/** The program's process: lib reads env, platform and nextTick from it. */
	process: any;
	/** Bindings of the platform's own (bindings.ts); with 'timers' and 'task_queue', those of its event loop. */
	bindings: Record<string, object>;
}

export interface Lib {
	require(id: string): any;
	internalBinding(name: string): any;
	primordials: object;
	messaging?: Messaging;
}

export function createLib(d: LibDeps): Lib {
	if (!d.native) observeStreams();
	const compile = d.compile ?? ((code: string, params: string[], filename: string) => compileFunction(params, code, filename));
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
					exists: d.exists,
					canBeRequiredByUsers: (n: string) => !n.startsWith("internal/"),
					canBeRequiredWithoutScheme: (n: string) => !n.startsWith("internal/"),
					canBeRequiredByRealm: () => true,
					normalizeRequirableId: (n: string) => n.replace(/^node:/, ""),
					getCanBeRequiredByUsersWithoutSchemeList: () => [],
					getAllBuiltinModuleIds: () => [],
				},
			};
		}
		// (runtime.ts does what the start of a program takes.)
		if (id === "internal/process/pre_execution" && d.native) return Object.fromEntries(["prepareMainThreadExecution", "prepareTestRunnerMainExecution", "prepareWorkerThreadExecution", "markBootstrapComplete", "initializeModuleLoaders", "loadPreloadModules"].map((name) => [name, () => {
			require("internal/console/global")[require("internal/console/constructor").kBindStreamsLazy](globalThis.process); // for what it prints
		}]));
		if (id === "internal/modules/esm/loader") return { getOrInitializeCascadedLoader: () => ({ import: d.importModule }) };
		if (!d.native && Object.hasOwn(PLATFORM_MODULES, id)) {
			m = { exports: PLATFORM_MODULES[id]!() };
			cache.set(id, m);
			return m.exports;
		}
		let code = d.source(id);
		if (code === undefined) throw new TypeError(`Missing internal module '${id}'`);
		m = { exports: {} };
		cache.set(id, m);
		const given: Record<string, unknown> = { exports: m.exports, require, module: m, process: d.process, internalBinding, primordials };
		if (id === "internal/url" && d.native) code = lazyPattern(code);
		else if (id === "internal/bootstrap/web/exposed-window-or-worker") code = lazyGlobals(code);
		else if (id === "internal/url") {
			code += PLATFORM_URL;
			given.platformToASCII = domainToASCII;
		} else if (id === "internal/util") code = code.replace("runInNewContext('this', undefined, { contextName: 'internal' })", "globalThis"); // for a RegExp that nobody changed: there is one realm
		else if (id === "internal/timers") code = steppedTimers(code);
		// A module that declares one of these itself gets no parameter of the name.
		const params = Object.keys(given).filter((n) => !new RegExp(`^(?:const|let)\\s*(?:\\{[^}]*\\b${n}\\b[^}]*\\}|${n}\\b)\\s*=`, "m").test(code));
		try {
			Reflect.apply(compile(code, params, `node:${id}`), undefined, params.map((n) => given[n]));
		} catch (e) {
			cache.delete(id);
			throw e;
		}
		return m.exports;
	};
	let native: Native | undefined;
	const hooks = () => internalBinding("async_wrap").forNative;
	/** What the bootstrap gives C++ (env_properties.h). */
	const values: Record<string, () => unknown> = {
		process_object: () => d.process,
		async_hooks_callback_trampoline: () => hooks().trampoline,
		async_hooks_init_function: () => hooks().init, async_hooks_before_function: () => hooks().before, async_hooks_after_function: () => hooks().after,
		async_hooks_destroy_function: () => hooks().destroy, async_hooks_promise_resolve_function: () => hooks().promise_resolve,
	};
	const internalBinding = createBindings(require, JSON.parse(d.source(CONSTANTS)!), d.native && ((name) => {
		if (!d.native!.names.includes(name)) return undefined;
		native ??= d.native!.create({ require, internalBinding, value: (n) => values[n]?.() });
		return native.binding(name);
	}), d.bindings);
	let messaging: Messaging | undefined;
	if (d.native) {
		const perContext: any = {};
		for (const id of ["domexception", "messageport"])
			compile(d.source(`internal/per_context/${id}`)!, ["exports", "primordials", "privateSymbols", "perIsolateSymbols"], `node:internal/per_context/${id}`)(perContext, primordials, internalBinding("util").privateSymbols, internalBinding("symbols"));
		messaging = createMessaging({
			require, internalBinding, types: internalBinding("types"), loop: d.loop!, nativeType: (o) => native?.typeOf(o), perContext,
			emitWarning: (text) => d.process.emitWarning(text), scope: d.scope!,
		});
		Object.assign(internalBinding("messaging"), messaging.binding);
		require("internal/worker/js_transferable").setup();
	}
	// As the bootstrap does (internal/bootstrap/node): NODE_DEBUG, which util.debuglog() reads, and the event loop.
	require("internal/util/debuglog").initializeDebugEnv(d.process.env.NODE_DEBUG);
	internalBinding("async_wrap").setupHooks(require("internal/async_hooks").nativeHooks);
	const { nextTick, runNextTicks } = require("internal/process/task_queues").setupTaskQueue();
	d.process.nextTick = nextTick;
	const { processImmediate, processTimers } = require("internal/timers").getTimerCallbacks(runNextTicks);
	internalBinding("timers").setupTimers(processImmediate, processTimers);
	return { require, internalBinding, primordials, messaging };
}
