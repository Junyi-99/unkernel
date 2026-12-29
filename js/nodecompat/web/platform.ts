// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// runtime.ts's Platform without Node: the modules from Node's own lib/
// sources (lib.ts), the event loop from loop.ts, and a stand-in for the
// host's process. For a browser's worker (worker-web.ts); nothing here is
// Node's or the DOM's.
//
// With node.wasm, Node's own C++ for HTTP, HTTP/2, TLS and crypto
// (native/build.ts), the runtime has a `nodeLib` and makes nearly all of the
// program's modules from lib/, its loaders included, on script.ts (contexts)
// and modulewrap.ts (ES modules). Without it there are the stand-ins below,
// which have no Brotli, Zstandard or contexts of node:vm.

import { createEsmEngine } from "./esm.ts";
import { createModuleWrap, isNamespace } from "./modulewrap.ts";
import { createScripts, sourceOf, watchInterrupts } from "./script.ts";
import { installStackTrace } from "./stack.ts";
import { BlockList } from "./blocklist.ts";
import { createHashes } from "./crypto.ts";
import { startClock, startLoop } from "./bindings.ts";
import { createLib, HELP } from "./lib.ts";
import { createNative } from "./native/glue.ts";
import { compileFunction, gc, hideBrowser, watchProxies } from "./engine.ts";
import { envObject } from "./env.ts";
import { exposeGlobals } from "./globals.ts";
import type { NodeLib } from "../nodelib.ts";
import { compileAhead } from "../nodeloader.ts";
import { createLoop } from "./loop.ts";
import { createGuestTls } from "./tls.ts";
import { createThreads, runThread, type ThreadExit, type ThreadStart } from "./threads.ts";
import type { InitMessage, Platform, Port } from "../runtime.ts";

/** What bundle-lib.ts writes as lib.json. */
export interface LibBundle {
	/** The sources of lib/ that programs use, by module id, and the version they are. */
	sources: Record<string, string>;
	version: string;
	versions: Record<string, string>;
	/** The ids of its other modules. */
	more: string[];
	/** process.config. */
	config: object;
	/** What internalBinding() has from node.wasm; empty where that was not built. */
	native: string[];
}

export interface WebPlatformOptions extends LibBundle {
	/** The source of what makes JavaScript of TypeScript (internal/deps/amaro). */
	loadTypes(): string;
	/** The sources of the modules in `more`: asked for once, by the first use of one. */
	loadMore(): Record<string, string>;
	/** The guest's TLS client (kwtls.zig), empty if it was not built. */
	loadTls(): Uint8Array;
	/** node.wasm (native/build.ts), asked for by the first use of a binding that it has. */
	loadNative(): WebAssembly.Module;
	/** The channel to the host. */
	port: Port;
}

export interface WebPlatform {
	platform: Platform;
	port: Port;
	/** This is a thread of a program, which starts when its parent says how. */
	beginThread(start: ThreadStart, run: (port: Port, init: InitMessage) => void): void;
	/** A thread that this one started is over. */
	threadExited(m: ThreadExit): void;
	/** A thread of the same program is over, whoever started it. */
	threadGone(thread: number): void;
	/** The program starts now, by this: the platform may have been ready, and waiting, for long. */
	begin(program: () => void): void;
	/** What may be done while there is no program yet, a step at a time. */
	ahead: (() => void)[];
}

/**
 * Modules every program loads (runtime.ts, and lib/fs and lib/console with
 * what they require), loaded before there is one. None of them looks at the
 * program's environment or directory as it loads.
 */
const PRELOAD = [
	"path", "events", "stream", "buffer", "util", "url", "os", "querystring", "string_decoder", "async_hooks", "diagnostics_channel", "console",
	"stream/promises", "internal/process/permission", "internal/readline/interface", "internal/webidl", "internal/encoding",
	"internal/console/constructor", "internal/process/promises",
];

/** Modules of lib/ that work on the bindings written here. */
const FROM_LIB = new Set([
	"assert", "assert/strict", "async_hooks", "buffer", "console", "diagnostics_channel", "events", "path", "path/posix", "path/win32",
	"punycode", "querystring", "readline", "readline/promises", "stream", "stream/promises", "stream/web", "stream/consumers",
	"string_decoder", "timers", "timers/promises", "url", "util", "util/types", "sys", "v8",
]);
/** And on those of node.wasm. */
const FROM_NATIVE = ["crypto", "perf_hooks", "worker_threads"];

/** The engine's own, for the code of files: the program gets another (see below). */
const { Function: EngineFunction } = globalThis;

/** How errors name a CommonJS file: by its path, as Node does, where the engine takes that. */
const sourceURL = (file: string): string => (/^[^\s"'%]+$/.test(file) ? file : `file://${encodeURI(file)}`);

/** Where an error was made, by its stack, with that line of the file. */
function sourcePositions(e: any, source: (file: string) => string | undefined) {
	const m = /^\s+at (?:.* \()?(file:\/\/)?(\/[^:]*):(\d+):(\d+)\)?$/m.exec(typeof e?.stack === "string" ? e.stack.split("\n    at ", 2).join("\n    at ") : "");
	if (!m) return undefined;
	const file = m[1] ? decodeURIComponent(m[2]!) : m[2]!, line = Number(m[3]), sourceLine = source(file)?.split("\n", line)[line - 1];
	return sourceLine === undefined ? undefined : { __proto__: null, sourceLine, scriptResourceName: m[1] ? `file://${m[2]}` : file, lineNumber: line, startColumn: Number(m[4]) - 1 };
}

/** Too big to be with the others. */
const TYPES = "internal/deps/amaro/dist/index";

export function createWebPlatform(o: WebPlatformOptions): WebPlatform {
	const g = globalThis as any;
	const handlers = new Map<string, ((...a: any[]) => void)[]>();
	const emit = (name: string, ...a: unknown[]): boolean => {
		const list = handlers.get(name);
		for (const f of list ?? []) f(...a);
		return !!list?.length;
	};
	/** An error nobody caught. */
	const uncaught = (e: unknown, fromPromise = false): void => {
		if (real._fatalException) real._fatalException(e, fromPromise); // setupProcess()'s, where the program has Node's own process
		else if (!emit("uncaughtException", e)) throw e;
	};
	const loop = createLoop(uncaught);
	/** Where the program's process takes what lib/ warns about (runtime.ts). */
	let takeWarning: ((...a: any[]) => void) | undefined;
	const clock = g.performance;
	let started = clock.now();
	let begun = false;
	// To block for ever is how a worker stops where it stands: the host ends it on the "exit" it was sent.
	const stop = (): never => {
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
		throw new Error("unreachable");
	};
	const hrtime: any = (prev?: [number, number]): [number, number] => {
		const ns = hrtime.bigint() - (prev ? BigInt(prev[0]) * 1000000000n + BigInt(prev[1]) : 0n);
		return [Number(ns / 1000000000n), Number(ns % 1000000000n)];
	};
	hrtime.bigint = () => BigInt(Math.round(clock.now() * 1e6));

	// Asked now: the runtime puts the program's own navigator in place, which asks os.
	const cores: number = g.navigator?.hardwareConcurrency ?? 1;
	const hasNative = o.native.length > 0;
	const real: any = {
		// lib/ asks this process: the program's directory and environment, once the runtime has set its own.
		get env() {
			return g.process !== real && g.process?.env ? g.process.env : {};
		},
		cwd: () => (g.process !== real ? g.process?.cwd?.() : undefined) ?? "/",
		argv: [], execArgv: [], platform: "linux", arch: "arm64", release: { name: "node" }, config: o.config,
		features: {
			inspector: false, debug: false, uv: true, ipv6: true, tls_alpn: hasNative, tls_sni: hasNative, tls_ocsp: hasNative, tls: hasNative,
			openssl_is_boringssl: false, cached_builtins: true, require_module: true, quic: false, typescript: false,
		},
		version: o.version, versions: o.versions, exitCode: undefined,
		hrtime,
		uptime: () => (clock.now() - started) / 1000,
		memoryUsage: Object.assign(() => ({ rss: 0, heapTotal: 0, heapUsed: 0, external: 0, arrayBuffers: 0 }), { rss: () => 0 }),
		cpuUsage: () => ({ user: 0, system: 0 }),
		resourceUsage: () => ({}),
		emitWarning: (...a: unknown[]) => takeWarning?.(...a),
		on(name: string, f: (...a: any[]) => void) {
			handlers.set(name, [...(handlers.get(name) ?? []), f]);
			return real;
		},
		listenerCount: (name: string) => handlers.get(name)?.length ?? 0,
		listeners: (name: string) => handlers.get(name) ?? [],
		emit,
		exit(code?: number) {
			emit("exit", code ?? real.exitCode ?? 0);
			stop();
		},
		reallyExit: stop,
	};
	/** The parts of 'process_methods' that are the engine's: what a browser tells of its memory, and time for that of a processor. */
	const heapUsed = (): number[] => {
		const m = clock.memory;
		return m ? [m.totalJSHeapSize, m.totalJSHeapSize, m.usedJSHeapSize, 0, 0] : [0, 0, 0, 0, 0];
	};
	const cpu = (to: Float64Array) => void (to[0] = Math.round((clock.now() - started) * 1000));
	const processMethods = {
		cpuUsage: cpu, threadCpuUsage: cpu, resourceUsage: cpu,
		memoryUsage: (to: Float64Array) => to.set(heapUsed()), rss: () => heapUsed()[0]!,
		constrainedMemory: () => 0, availableMemory: () => clock.memory?.jsHeapSizeLimit ?? 2 ** 31,
		getActiveResourcesInfo: () => Object.entries(loop.waiting()).flatMap(([name, n]) => new Array(n).fill(name)),
	};

	/** In a thread: tells the page that it is over. */
	let leave: ((code: number) => never) | undefined;
	// The program's own module, while its top-level await is not over.
	let unsettled = false;
	// Nothing left to wait for: as Node, "beforeExit", and "exit" if that asked for nothing more.
	let before = false, gone = false;
	const exitCode = (): number | undefined => (fields[2] ? fields[1] : real.exitCode);
	loop.onIdle(() => {
		if (!begun || gone) return;
		if (!before) {
			before = true;
			real.emit("beforeExit", exitCode() ?? 0);
			loop.portRef(false);
			// It asked for something: there is another after that.
			if (loop.busy()) before = false;
		} else {
			// (As for an exit code that the program has set, only without one.)
			const stalled = contexts && !exitCode() ? contexts.wraps.unsettled(g[lib.internalBinding("util").privateSymbols.entry_point_module_private_symbol]) : [];
			if (stalled.length) {
				if (lib.require("internal/options").getOptionValue("--warnings")) for (const at of stalled) g.process._rawDebug(`Warning: Detected unsettled top-level await at ${at}\n`);
				g.process.exitCode = 13;
			} else if (unsettled) g.process.emit("warning", Object.assign(new Error("Detected unsettled top-level await"), { name: "Warning" }));
			gone = true;
			fields[0] = 1; // process._exiting
			real._exiting = true;
			const code = exitCode() ?? (unsettled ? 13 : 0);
			try {
				real.emit("exit", code);
			} catch (e) {
				uncaught(e);
			}
			leave?.(Number(exitCode() ?? code));
		}
	});
	const portOn = (to: Port): Port => ({
		post: to.post,
		onMessage: (cb) => to.onMessage((m) => {
			before = false;
			loop.enter(() => cb(m));
		}),
		ref: (on) => {
			if (on) before = false;
			loop.portRef(on);
		},
	});
	const port = portOn(o.port);

	// Node has none of these, and a library that sees them takes the program for a page's: axios then goes by
	// XMLHttpRequest, on the browser's network and its CORS rules instead of the guest's.
	for (const name of ["XMLHttpRequest", "importScripts", "WorkerGlobalScope"]) delete g[name];
	// By this lib knows an EventTarget (events.setMaxListeners of an AbortSignal); the subclasses inherit it.
	g.EventTarget[Symbol.for("nodejs.event_target")] = true;
	// Node's performance has this and a browser's does not; the undici that packages bundle calls it after each request.
	clock.markResourceTiming ??= () => {};
	// What the browser reports of a throw or a rejection nobody caught.
	g.addEventListener?.("error", (e: any) => {
		e.preventDefault();
		loop.enter(() => uncaught(e.error ?? e.message));
	});
	g.addEventListener?.("unhandledrejection", (e: any) => {
		e.preventDefault();
		loop.rejected(false, e.promise, e.reason);
	});
	g.addEventListener?.("rejectionhandled", (e: any) => loop.rejected(true, e.promise, e.reason));

	const others = new Set(o.more);
	let more: Record<string, string> | undefined;
	const source = (id: string): string | undefined => o.sources[id] ?? (id === TYPES ? o.loadTypes() || undefined : undefined) ?? (others.has(id) ? (more ??= o.loadMore())[id] : undefined);
	let scope = "";
	const lib = createLib({ loop, scope: () => scope, source, exists: (id) => id in o.sources || id === TYPES || others.has(id), process: real, importModule: (specifier, parentURL) => esm.dynamicImport(specifier, parentURL),
		bindings: { ...loop.bindings, process_methods: processMethods, errors: { triggerUncaughtException: uncaught } },
		native: hasNative ? {
			names: o.native,
			create: (d) => createNative({
				...d, module: o.loadNative(), later: loop.later, timer: loop.timer, uncaught, emitWarning: (...a) => real.emitWarning(...a),
				stderr: (text) => real._rawDebug?.(text.replace(/\n$/, "")),
				aborted(why): never {
					uncaught(new Error(`nodecompat: node.wasm: ${why}`));
					return stop();
				},
			}),
		} : undefined,
	});
	// What C++ keeps of process.exitCode and process._exiting.
	const fields = real[lib.internalBinding("util").privateSymbols.exit_info_private_symbol] = new Int32Array(3);
	/** Compiled while there was no program yet. */
	const ahead = new Map<string, Function>();
	const nodeLib: NodeLib = {
		source: (id) => source(id)!,
		require: (id) => lib.require(id),
		internalBinding: lib.internalBinding,
		primordials: lib.primordials,
		compile(code, params, filename) {
			const fn = ahead.get(filename);
			ahead.delete(filename);
			return fn ?? compileFunction(params, code, filename);
		},
		ahead: (code, params, filename) => void ahead.set(filename, compileFunction(params, code, filename)),
	};
	if (hasNative) {
		nodeLib.stackTraces = () => installStackTrace(lib.require("internal/errors"));
		hideBrowser();
		// (With --frozen-intrinsics it is set when nothing can be added.)
		let entry: unknown;
		Object.defineProperty(g, lib.internalBinding("util").privateSymbols.entry_point_module_private_symbol, { get: () => entry, set: (m) => (entry = m), enumerable: false, configurable: true });
		Object.defineProperty(g, "global", { value: g, writable: true, enumerable: true, configurable: true });
		// As lib/internal/bootstrap/node.js has them.
		for (const name of ["process", "Buffer"]) {
			let value: unknown;
			Object.defineProperty(g, name, { get() { return value; }, set(v) { value = v; }, enumerable: false, configurable: true });
		}
	}
	g.Buffer = lib.require("buffer").Buffer;
	Object.assign(g, (({ setTimeout, setInterval, setImmediate, clearTimeout, clearInterval, clearImmediate }) => ({ setTimeout, setInterval, setImmediate, clearTimeout, clearInterval, clearImmediate }))(lib.require("timers")));
	if (hasNative) {
		exposeGlobals(lib);
		watchProxies();
	}

	const refusing = (module: string, names: string) => Object.fromEntries(names.split(" ").map((name) => [name, function () {
		throw Object.assign(new Error(`nodecompat: ${module}.${name} is not available in the browser`), { code: "ERR_UNSUPPORTED_OPERATION" });
	}]));
	const own: Record<string, () => unknown> = {
		// What the runtime refuses, by its names.
		cluster: () => refusing("cluster", "Worker disconnect fork setupMaster setupPrimary"),
		inspector: () => refusing("inspector", "Session close open url waitForDebugger"),
		repl: () => refusing("repl", "REPLServer Recoverable start"),
		trace_events: () => refusing("trace_events", "createTracing getEnabledCategories"),
		wasi: () => refusing("wasi", "WASI"),
		perf_hooks: () => ({
			performance: globalThis.performance, PerformanceObserver: (globalThis as any).PerformanceObserver,
			// Nothing here can measure the delay: a histogram that stays empty.
			monitorEventLoopDelay: () => ({ enable: () => true, disable: () => true, reset: () => {}, min: 0, max: 0, mean: 0, stddev: 0, percentile: () => 0 }),
		}),
		os: () => ({
			constants: lib.internalBinding("constants").os,
			cpus: () => Array.from({ length: cores }, () => ({ model: "unkernel", speed: 0, times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 } })),
			availableParallelism: () => cores,
			release: () => "7.3.0", version: () => "unkernel", uptime: () => real.uptime(), loadavg: () => [0, 0, 0],
			totalmem: () => 1 << 30, freemem: () => 1 << 29, networkInterfaces: () => ({}), getPriority: () => 0, setPriority: () => {},
		}),
		tty: () => ({ ReadStream: class ReadStream {}, WriteStream: class WriteStream {} }),
		vm: () => ({
			...refusing("vm", "createContext runInContext runInNewContext measureMemory"), // there is one context in a worker
			runInThisContext: (code: string) => (0, eval)(code),
			isContext: () => false,
			compileFunction: (code: string, params: string[] = []) => new Function(...params, code),
			Script: class {
				code: string;
				constructor(code: string) {
					this.code = code;
				}
				runInThisContext() {
					return (0, eval)(this.code);
				}
			},
		}),
		// What runtime.ts fills in itself, or completes its own modules from.
		module: () => ({}),
		// What the runtime's net, dns and http (http.ts) take from the platform's.
		net: () => {
			const { isIP, isIPv4, isIPv6 } = lib.require("internal/net");
			return { isIP, isIPv4, isIPv6, BlockList: hasNative ? lib.require("internal/blocklist").BlockList : BlockList };
		},
		http: () => ({
			METHODS: "ACL BIND CHECKOUT CONNECT COPY DELETE GET HEAD LINK LOCK M-SEARCH MERGE MKACTIVITY MKCALENDAR MKCOL MOVE NOTIFY OPTIONS PATCH POST PROPFIND PROPPATCH PURGE PUT QUERY REBIND REPORT SEARCH SOURCE SUBSCRIBE TRACE UNBIND UNLINK UNLOCK UNSUBSCRIBE".split(" "),
			// The table as lib has it.
			STATUS_CODES: new Function(`return ${/const STATUS_CODES = (\{[\s\S]*?\n\});/.exec(source("_http_server")!)![1]}`)(),
		}),
		// Only for the runtime's net to tell a TLSSocket: the program's tls is Platform.tls.
		tls: () => ({ TLSSocket: class TLSSocket {} }),
		crypto: () => {
			const { Buffer } = lib.require("buffer");
			const fill = <T extends ArrayBufferView>(view: T): T => {
				const bytes = new Uint8Array(view.buffer as ArrayBuffer, view.byteOffset, view.byteLength);
				for (let i = 0; i < bytes.length; i += 65536) crypto.getRandomValues(bytes.subarray(i, i + 65536));
				return view;
			};
			// The rest of node:crypto: named, so that an ES module importing one links, and refusing when called.
			const refused = refusing("crypto", "argon2 argon2Sync checkPrime checkPrimeSync createCipheriv createDecipheriv createDiffieHellman createDiffieHellmanGroup createECDH createMac createPrivateKey createPublicKey createSecretKey createSign createVerify diffieHellman generatePrime generatePrimeSync getCipherInfo getDiffieHellman hkdf hkdfSync parsePKCS12 pbkdf2 pbkdf2Sync generateKeyPair generateKeyPairSync generateKey generateKeySync privateDecrypt privateEncrypt publicDecrypt publicEncrypt scrypt scryptSync sign setEngine setFips verify encapsulate decapsulate Certificate Cipheriv Decipheriv DiffieHellman DiffieHellmanGroup ECDH KeyObject Sign Verify X509Certificate");
			return {
				...refused,
				...createHashes(Buffer, lib.require("stream").Transform, real.nextTick),
				getHashes: () => ["md5", "sha1", "sha224", "sha256", "sha384", "sha512"], getCiphers: () => [], getCurves: () => [], getMacs: () => [], getFips: () => 0, constants: {},
				timingSafeEqual: (a: ArrayBufferView, b: ArrayBufferView) => {
					if (a.byteLength !== b.byteLength) throw Object.assign(new RangeError("Input buffers must have the same byte length"), { code: "ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH" });
					const x = new Uint8Array(a.buffer as ArrayBuffer, a.byteOffset, a.byteLength), y = new Uint8Array(b.buffer as ArrayBuffer, b.byteOffset, b.byteLength);
					let different = 0;
					for (let i = 0; i < x.length; i++) different |= x[i]! ^ y[i]!;
					return different === 0;
				},
				webcrypto: g.crypto, subtle: g.crypto?.subtle, getRandomValues: (v: Uint8Array) => fill(v),
				randomUUID: () => g.crypto.randomUUID(),
				randomFillSync: (v: any, offset = 0, size = v.length - offset) => (fill(v.subarray(offset, offset + size)), v),
				randomBytes: (n: number, cb?: Function) => {
					const b = fill(Buffer.allocUnsafe(n));
					if (!cb) return b;
					real.nextTick(cb, null, b);
				},
				randomInt: (min: number, max?: number, cb?: Function) => {
					if (typeof max === "function") [cb, max] = [max, undefined];
					if (max === undefined) [min, max] = [0, min];
					const range = max - min;
					const limit = 2 ** 48 - (2 ** 48 % range);
					let x: number;
					do {
						const w = fill(new Uint32Array(2)) as Uint32Array;
						x = w[0]! * 65536 + (w[1]! & 0xffff);
					} while (x >= limit);
					if (!cb) return min + (x % range);
					real.nextTick(cb, null, min + (x % range));
				},
			};
		},
		// No Brotli: its stream is named but not there, so that axios, which looks, does not ask a server for
		// what cannot be decoded. Zstd's stays (failing when used): undici binds it as it loads.
		zlib: () => {
			const zlib = lib.require("zlib");
			if (hasNative) return zlib;
			const out = Object.create(Object.getPrototypeOf(zlib), Object.getOwnPropertyDescriptors(zlib));
			for (const name of Object.keys(out))
				if (name === "createBrotliCompress" || name === "createBrotliDecompress") Object.defineProperty(out, name, { value: undefined, enumerable: true, configurable: true, writable: true });
			return out;
		},
		// Packages read HTTP/2's constants without using it (npm's agent): no HTTP/2 itself.
		http2: () => {
			const status = Object.entries(require("http").STATUS_CODES as Record<string, string>).map(([code, text]) => [`HTTP_STATUS_${text.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`, Number(code)]);
			const PSEUDO = ["status", "method", "path", "authority", "scheme", "protocol"];
			const constants = new Proxy(Object.fromEntries(status) as Record<string, unknown>, {
				get: (t, k) => {
					if (typeof k !== "string" || k in t) return t[k as string];
					const m = /^HTTP2_(HEADER|METHOD)_(\w+)$/.exec(k);
					if (!m) return undefined;
					if (m[1] === "METHOD") return m[2]!.replaceAll("_", "-");
					const name = m[2]!.toLowerCase().replaceAll("_", "-");
					return PSEUDO.includes(name) ? `:${name}` : name;
				},
			});
			const none = () => {};
			return { constants, connect: none, createServer: none, createSecureServer: none, getDefaultSettings: none };
		},
	};
	const cache = new Map<string, unknown>();
	const fromLib = new Set([...FROM_LIB, ...hasNative ? FROM_NATIVE : []]);
	const require = (name: string): any => {
		if (fromLib.has(name)) return lib.require(name);
		let m = cache.get(name);
		if (m === undefined) {
			const make = own[name];
			// Others (the network modules the runtime has its own of) are empty: nothing to complete with.
			m = make ? make() : {};
			cache.set(name, m);
		}
		return m;
	};

	// ES modules (esm.ts here), and import() in the CommonJS and eval sources.
	let parse: ((source: string, options: object) => unknown) | undefined;
	// acorn with a scope's declared names in Sets: its own lists are arrays,
	// searched at each declaration and export, which is quadratic in the size of
	// a scope, seconds at the start of a bundled program (.agents/js.md).
	const createParse = (acorn: any) => {
		// What acorn does with such a list: push, indexOf as "is it there", and [0].
		class Names {
			all = new Set<string>();
			declare 0?: string;
			push(name: string) {
				if (!this.all.size) this[0] = name;
				this.all.add(name);
			}
			indexOf(name: string) {
				return this.all.has(name) ? 0 : -1;
			}
		}
		const { comma, parenR } = acorn.tokTypes;
		const Parser = acorn.Parser.extend((Base: any) => class extends Base {
			// V8 has a message of its own for a call that does not end: the lists that the parser is in, by what closes them.
			lists: unknown[] = [];
			within(closes: unknown, parse: () => unknown) {
				this.lists.push(closes);
				const node = parse();
				this.lists.pop();
				return node;
			}
			parseExprList(close: unknown, ...a: unknown[]) {
				return this.within(close, () => super.parseExprList(close, ...a));
			}
			parseObj(...a: unknown[]) {
				return this.within(undefined, () => super.parseObj(...a));
			}
			parseBindingList(...a: unknown[]) {
				return this.within(undefined, () => super.parseBindingList(...a));
			}
			parseParenAndDistinguishExpression(...a: unknown[]) {
				return this.within(undefined, () => super.parseParenAndDistinguishExpression(...a));
			}
			expect(type: unknown) {
				if (type === comma && this.type !== comma && this.lists.at(-1) === parenR) this.raise(this.start, "missing ) after argument list");
				super.expect(type);
			}
			enterScope(flags: number) {
				super.enterScope(flags);
				const scope = this.currentScope();
				scope.var = new Names();
				scope.lexical = new Names();
				scope.functions = new Names();
			}
		});
		return (source: string, options: object) => Parser.parse(source, options);
	};
	const parseWith = (source: string, options: object) => (parse ??= createParse(lib.require("internal/deps/acorn/acorn/dist/acorn")))(source, options);
	// What Node's own loaders, vm and REPL take of C++ (nodeloader.ts), where there is the rest of it.
	const contexts = hasNative ? (() => {
		const { privateSymbols } = lib.internalBinding("util"), symbols = lib.internalBinding("symbols");
		const errors = lib.internalBinding("errors");
		let mapped: ((name: string, line: number, column: number) => string | undefined) | undefined;
		errors.setGetSourceMapErrorSource = (f: typeof mapped) => void (mapped = f);
		const read = (file: string): string | undefined => {
			try {
				return g.process.getBuiltinModule("fs").readFileSync(file, "utf8");
			} catch { /* it is gone, or was never there */ }
		};
		errors.getErrorSourcePositions = (e: unknown) => sourcePositions(e, (name) => sourceOf(name) ?? read(name)) ?? { __proto__: null, sourceLine: "", scriptResourceName: "", lineNumber: 1, startColumn: 0 };
		const memo = <T>(_key: string, make: () => T): T => make();
		const scripts = createScripts({ parse: parseWith, require: lib.require, privateSymbols, symbols, memo, warn: (text) => g.process.emit("warning", Object.assign(new Error(text), { name: "Warning" })), mapped: (...a) => (g.process.sourceMapsEnabled ? mapped?.(...a) : undefined) });
		const wraps = createModuleWrap({ parse: parseWith, require: lib.require, privateSymbols, symbols, memo, scripts });
		Object.assign(lib.internalBinding("contextify"), scripts.binding);
		Object.assign(lib.internalBinding("module_wrap"), wraps.binding);
		lib.internalBinding("types").isModuleNamespaceObject = isNamespace;
		Object.assign(lib.internalBinding("builtins"), { builtinIds: [...Object.keys(o.sources), ...o.more, TYPES].filter((id) => !id.startsWith("internal/nodecompat/")).sort() });
		// For process.binding("natives") alone.
		Object.defineProperties(lib.internalBinding("builtins"), {
			natives: { enumerable: true, get: () => Object.fromEntries((lib.internalBinding("builtins").builtinIds as string[]).map((id) => [id, source(id)])) },
			configs: { enumerable: true, get: () => JSON.stringify(o.config) },
		});
		lib.internalBinding("modules").setLazyPathHelpers = (meta: any, url: string) => {
			const filename = lib.require("internal/url").fileURLToPath(url);
			meta.dirname = lib.require("path").dirname(filename);
			meta.filename = filename;
		};
		return { scripts, wraps, id: symbols.vm_dynamic_import_default_internal as symbol };
	})() : undefined;
	const esm = createEsmEngine({
		parse: parseWith,
		platformBuiltin: require,
	});
	const importFrom = (file: string) => (specifier: unknown, options?: unknown) => esm.dynamicImport(specifier, `file://${encodeURI(file)}`, options);
	/** The engine does not say where a syntax error is, unlike Node, which shows the line: acorn does. */
	const located = (e: unknown, code: string, filename: string): unknown => {
		if (!(e instanceof SyntaxError) || typeof e.stack !== "string") return e;
		try {
			parseWith(code, { ecmaVersion: "latest", sourceType: "script", allowReturnOutsideFunction: true });
		} catch (at: any) {
			const line = code.split("\n", at.loc?.line ?? 0).at(-1);
			if (at.loc && line!.length < 500) e.stack = `${filename}:${at.loc.line}\n${line}\n${" ".repeat(at.loc.column)}^\n\n${e.stack}`;
		}
		return e;
	};
	const compile = (code: string, params: string[], filename: string): Function => {
		const text = esm.rewriteImports(code);
		try {
			return compileFunction(["__kw_import"], `return function(${params.join(",")}){${text}\n}`, sourceURL(filename))(importFrom(filename));
		} catch (e) {
			throw located(e, code, filename);
		}
	};

	// import() in what a program compiles itself: CommonJS packages keep it from their transpiler with
	// new Function("s", "return import(s)"). The engine's own would ask the browser for the file.
	const led = (args: unknown[]): unknown[] => {
		const body = args.at(-1);
		const text = typeof body === "string" ? esm.rewriteImports(body) : body;
		if (text === body) return args;
		g.__kw_import ??= contexts ? contexts.scripts.importer(contexts.id, g.process.argv[1] ?? `${g.process.cwd()}/`) : importFrom(g.process.argv[1] ?? `${g.process.cwd()}/[eval]`);
		return [...args.slice(0, -1), text];
	};
	g.Function = EngineFunction.prototype.constructor = new Proxy(EngineFunction, {
		apply: (f, self, args) => Reflect.apply(f, self, led(args)),
		construct: (f, args, target) => Reflect.construct(f, led(args), target === g.Function ? f : target),
	});

	const tls: Platform["tls"] = ({ fs, spawn, env }) => createGuestTls({
		fs, spawn, env,
		helper: () => {
			const bytes = o.loadTls();
			return bytes.length ? lib.require("buffer").Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length) : undefined;
		},
		Duplex: lib.require("stream").Duplex,
		isIP: require("net").isIP,
	});
	// No threads of the program's yet: starting one fails, the rest of the module is the main thread's.
	const noWorkers = () => {
		const environment = new Map<unknown, unknown>();
		return {
			isMainThread: true, isInternalThread: false, threadId: 0, parentPort: null, workerData: null, resourceLimits: {}, SHARE_ENV: Symbol.for("nodejs.worker_threads.SHARE_ENV"),
			Worker: class Worker {
				constructor() {
					throw Object.assign(new Error("nodecompat: worker_threads' Worker is not available in the browser yet"), { code: "ERR_UNSUPPORTED_OPERATION" });
				}
			},
			MessageChannel: g.MessageChannel, MessagePort: g.MessagePort, BroadcastChannel: g.BroadcastChannel,
			markAsUntransferable: () => {}, isMarkedAsUntransferable: () => false, markAsUncloneable: () => {},
			getEnvironmentData: (key: unknown) => environment.get(key), setEnvironmentData: (key: unknown, value: unknown) => void environment.set(key, value),
			receiveMessageOnPort: () => undefined,
		};
	};
	let origin = 0;
	const threads = createThreads({ lib, loop, post: o.port.post, env: () => real.env, origin: () => origin });
	const platform: Platform = {
		...hasNative ? { nodeLib, bare: true } : { fsLib: nodeLib },
		...hasNative ? { threads, env: envObject } : { noWorkers },
		tls,
		require, process: real, version: o.version, versions: o.versions, compile,
		useInterrupts: watchInterrupts,
		runScript: (code) => {
			g.__kw_import = importFrom(`${g.process.cwd()}/[eval]`);
			return (0, eval)(esm.rewriteImports(code));
		},
		registerHooks: esm.registerHooks,
		onWarning: (cb) => void (takeWarning = cb),
		useModuleFiles(files) {
			esm.useFiles(files);
			lib.internalBinding("errors").getErrorSourcePositions = (e: unknown) => sourcePositions(e, files.source);
		},
		useOptions(binding: any) {
			// (There are no frames of V8's to keep an async context in.)
			const values = binding.getCLIOptionsValues();
			lib.internalBinding("options").values = { ...values, "--async-context-frame": false };
			if (hasNative && values["--expose-gc"]) Object.defineProperty(g, "gc", { value: gc, writable: true, enumerable: false, configurable: true });
			lib.internalBinding("options").info = () => {
				const info = binding.getCLIOptionsInfo(), help = lib.require(HELP);
				for (const [name, option] of info.options) info.options.set(name, { ...option, helpText: help[name] });
				return info;
			};
			lib.require("internal/options").refreshOptions();
		},
		importEsm: (url) => {
			unsettled = true;
			return esm.importEsm(url).finally(() => (unsettled = false));
		},
		checkEsm: esm.check,
		requireEsm: (file) => esm.requireEsm(`file://${encodeURI(file)}`),
	};
	for (const id of PRELOAD) if (o.sources[id] !== undefined) lib.require(id);
	const begin = (program: () => void, from?: number): void => {
		begun = true;
		started = clock.now();
		origin = startClock(from);
		loop.start();
		loop.enter(program);
		startLoop();
	};
	return {
		platform, port,
		begin, ahead: hasNative ? compileAhead(nodeLib) : [],
		threadExited: threads.exited, threadGone: (thread) => lib.messaging?.gone(thread),
		beginThread(start, run) {
			leave = (code) => {
				o.port.post({ t: "exit", code }, []);
				return stop();
			};
			platform.env = (vars) => envObject({ ...start.env, ...vars });
			if (start.gc) Object.defineProperty(g, "gc", { value: gc, writable: true, enumerable: false, configurable: true });
			begin(() => runThread({
				lib, real, start, leave: leave!,
				run({ init, hostPort }) {
					hostPort.start();
					run(portOn({
						post: (m, t) => hostPort.postMessage(m, (t ?? []) as Transferable[]),
						onMessage: (cb) => hostPort.addEventListener("message", (e) => cb(e.data)),
						ref() {},
					}), init);
				},
			}), start.origin);
		},
	};
}
