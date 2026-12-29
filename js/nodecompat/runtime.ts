// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The Node runtime that runs in a worker of the host's own JS engine: the
// program's JavaScript runs natively there, while everything that belongs
// to the guest (files, later processes and sockets) goes to the guest
// process that stands for `node` (kwcmd, js/core/commands.ts) and is done
// by the guest's kernel. See host.ts for the other end.
//
// The runtime does not depend on a platform: its entry (worker-node.ts for
// Node, web/worker-web.ts for browsers) gives it a message port and the modules of
// the platform it builds on (path, events, stream, buffer, ...).

import { MODULES } from "./modules/index.ts";
import { engineNeeds } from "./flags.ts";
import { createInternals } from "./internals.ts";
import { processProperties } from "./modules/process.ts";
import { createNodeModules, SCHEME_ONLY } from "./nodemods.ts";
import { createFs, type Answer } from "./guestfs.ts";
import { createNodeFs } from "./nodefs.ts";
import { createGuestNet, GUEST_MODULES } from "./guestnet.ts";
import { inspectorProcess, wanted, type InspectorBinding } from "./inspectorbinding.ts";
import { parseOptions } from "./options.ts";
import { gather, Args, ERRNO, OP } from "./protocol.ts";
import { BUILTIN_KEY, CJS_KEY, createEsm, fileUrl, type Hooks } from "./esm.ts";
import { createModuleFiles, type ModuleFiles } from "./modfiles.ts";
import { createNodeLoader, loaderSpec, type NodeLoader } from "./nodeloader.ts";
import { createResolver } from "./resolve.ts";
import { runTask } from "./taskrun.ts";
import { EV, FSOP, SIGNALS } from "./svc.ts";
import { createProcessBindings, PROCOP, setupProcess, type ProcessDeps } from "./processbinding.ts";
import { SpinWait } from "../core/spin.ts";
import { DirectCalls, isDirect, SYNC_FLAG, type DirectMemory } from "./direct.ts";
import { createStdio } from "./stdio.ts";
import { guestInterfaces } from "./udpbinding.ts";
import { createPermission, guardFs, guardKeyStore, setupPermission } from "./permission.ts";
import { createTracing, type Tracing } from "./traceevents.ts";
import { createWorkerBinding, sendFileHandles, trackFds, workerProcess, type WorkerData, type WorkerInit } from "./workers.ts";

/** What the host sends first (host.ts). */
export interface InitMessage {
	t: "init";
	argv: string[];
	/** The guest process's argv[0] (absent for a worker). */
	argv0?: string;
	env: Record<string, string>;
	cwd: string;
	pid: number; uid: number; gid: number;
	isTTY: { stdin: boolean; stdout: boolean; stderr: boolean };
	/** What 0 to 2 are, where the guest tells (js/core/commands.ts). */
	stdioTypes?: import("../core/commands.ts").HostCommandContext["stdioTypes"];
	rows: number; cols: number;
	/** The channel for blocking calls: 16 bytes of Int32 control, then the data. */
	sab: SharedArrayBuffer;
	/** The memory shared with the guest, where the program may have it (direct.ts). */
	direct?: DirectMemory;
	/** The guest's kwcmd has the process and socket service (svc.ts). */
	svc?: boolean;
	/** The host allows the program the V8 inspector (node.ts), and serves its port (inspect-host.ts). */
	inspect?: boolean;
	/** The second worker of a program whose options need one of their own (flags.ts). */
	again?: boolean;
	/** Numbers for the whole program, its worker threads included: the last channel of the service, the last thread. */
	ids?: SharedArrayBuffer;
	/** Nobody else's, for the names of what is shared by the whole host process (disarm.ts). */
	scope?: string;
	/** Set for a worker the program started with worker_threads (workers.ts). */
	worker?: WorkerInit;
}

export interface Port {
	post(msg: unknown, transfer?: Transferable[]): void;
	onMessage(cb: (msg: any) => void): void;
	/** The port keeps the worker alive while something waits for an answer. */
	ref(on: boolean): void;
	/** Messages that have come and whose turn it is not yet; undefined where the platform cannot tell. */
	arrived?(): readonly any[];
}

/** What came of SIGINT since start(), which can be nested. */
export interface Interrupts {
	start(): void;
	/** Whether there is one that nobody has taken. */
	stop(): boolean;
	came(): boolean;
}

/** The platform's modules the runtime builds on. */
export interface Platform {
	/** Node's own lib/ sources and internals, where the platform has them (nodelib.ts). */
	nodeLib?: import("./nodelib.ts").NodeLib;
	/** Node's own lib/ for nodefs.ts alone, where there is no `nodeLib` (a platform that cannot run Node's http). */
	fsLib?: import("./nodelib.ts").NodeLib;
	/**
	 * Under `nodeLib` there is only the JavaScript engine, without what V8 gives Node beside it: no inspector or
	 * trace events, and contexts and ES modules that are made of eval().
	 */
	bare?: boolean;
	/** For a platform that has to stop scripts itself on SIGINT. */
	useInterrupts?: (interrupts: Interrupts) => void;
	/** The options of the program (options.ts), for the modules of the platform's own lib/. */
	useOptions?: (binding: Record<string, unknown>) => void;
	require(name: string): any;
	/** Compile a function body (vm.compileFunction where there is one). */
	compile?: (code: string, params: string[], filename: string) => Function;
	/** The platform's own process: exit and exit events, nextTick, hrtime. */
	process: NodeJS.Process;
	/** process.env as the platform makes it: its values are strings, and worker threads can share it. */
	env?: (vars: Record<string, string>, worker: boolean) => Record<string, string>;
	/** What the platform's own modules warn about goes to `cb` instead of the platform's stderr. */
	onWarning?: (cb: (...a: any[]) => void) => void;
	version: string;
	versions: Record<string, string>;
	/** For V8's options (flags.ts), where the platform can do something about them: what --expose-gc gives, the flag itself, and the MB of memory a program may use. */
	engine?: { gc(): unknown; exposeGc(on: boolean): void; heapLimit(): number };
	/** ES modules (esm.ts): install synchronous resolve/load hooks into the platform's own ESM engine. */
	registerHooks?: (hooks: Hooks) => void;
	/** For such an engine: the guest's files in batches, and a place for its cache (modfiles.ts). */
	useModuleFiles?: (files: ModuleFiles) => void;
	/** `import(url)` for the main program, and `require(file)` for an ES module (the engine's own require(esm)). */
	importEsm?: (url: string) => Promise<unknown>;
	/** Throw what is wrong with the syntax of an ES module, for --check. */
	checkEsm?: (url: string, source: string) => void;
	requireEsm?: (file: string) => any;
	/** Run a classic script so that import() inside it works (vm.Script with the default loader). */
	runScript?: (code: string, filename: string) => unknown;
	/** node:worker_threads of a platform that cannot start workers: the main thread's side of it. */
	noWorkers?: () => unknown;
	/** node:tls, where the platform has none that works on the guest's sockets (web/tls.ts). */
	tls?: (deps: { fs: any; spawn(file: string, args: string[], options: object): any; env(): Record<string, string | undefined> }) => any;
	/** worker_threads: the platform's threads, which run this runtime (disarm.ts; the program's Workers start them, workers.ts). */
	threads?: Pick<typeof import("./disarm.ts"), "startThread" | "invalidOptions"> & {
		/** Where the program's MessageChannel is not one that a thread and the host can have the ends of. */
		channel?(): MessageChannel;
	};
}

/** Modules that are the platform's as they are: they do not touch what belongs to the guest. */
const PASSTHROUGH = new Set([
	"assert", "assert/strict", "async_hooks", "buffer", "constants", "crypto", "diagnostics_channel", "_stream_duplex", "_stream_passthrough", "_stream_readable", "_stream_transform", "_stream_writable", "events", "path", "path/posix", "path/win32",
	"perf_hooks", "punycode", "querystring", "readline", "readline/promises", "stream", "stream/promises", "stream/web", "stream/consumers",
	"string_decoder", "timers", "timers/promises", "url", "util", "util/types", "vm", "zlib", "sys", "v8", "console",
]);
/** Modules that would reach the platform's own machine instead of the guest: refused until they are implemented against the guest. */
const REFUSED = new Set([
	"cluster", "dgram", "http2", "inspector", "inspector/promises", "repl", "trace_events",
	"wasi", "worker_threads", "domain",
]);
const NO_INSPECTOR = "Inspector is not available (nodecompat: the host allows it with NODECOMPAT_INSPECTOR=1)";
/** Properties of process that are there when an option has a value. */
const OPTION_PROPERTIES = [
	["noDeprecation", "--deprecation", false], ["traceDeprecation", "--trace-deprecation", true],
	["throwDeprecation", "--throw-deprecation", true], ["traceProcessWarnings", "--trace-warnings", true],
] as const;

export function run(hostPort: Port, init: InitMessage, plat: Platform): void {
	const path = plat.require("path") as typeof import("node:path");
	const { EventEmitter } = plat.require("events") as typeof import("node:events");
	const { Readable, Writable } = plat.require("stream") as typeof import("node:stream");
	const { Buffer: Buf } = plat.require("buffer") as typeof import("node:buffer");
	const real = plat.process;
	const enc = new TextEncoder();

	let cwd = init.cwd || "/";
	/** The working directory: a worker thread's is the main thread's, which may have changed it. */
	const getCwd = (): string => {
		const w = init.worker;
		if (w && w.cwdSeen !== (w.cwdSeen = Atomics.load(w.cwdCounter, 0))) {
			const now = bridge.sync(OP.REALPATH, new Args().str(".").done());
			if (!now.errno) cwd = new TextDecoder().decode(now.data);
		}
		return cwd;
	};

	const fsLib = plat.fsLib ?? plat.nodeLib;

	// Asynchronous file system requests made in one turn go together, and before anything else that is posted after them.
	const requests = gather<{ id: number; op: number; args: Uint8Array }>((all) =>
		hostPort.post(all.length > 1 ? { t: "fsbatch", requests: all } : { t: "fs", ...all[0], sync: false }));
	const port: Port = {
		...hostPort,
		post(m, t) {
			requests.flush();
			// A process may do anything to the files.
			if ((m as any).t === "svc") nodeLoader?.forget();
			inOrder = false;
			hostPort.post(m, t);
		},
	};

	/** Node's own module loaders, where the platform can run them; they are told of each request, for what they know of the files. */
	let nodeLoader: NodeLoader | undefined;

	// -- the bridge to the guest's file system service -----------------------
	const ctl = new Int32Array(init.sab, 0, 4);
	const dataStart = 16;
	let nextId = 1;
	const pending = new Map<number, { op: number; resolve: (a: Answer) => void; reject: (e: Error) => void }>();
	let refs = 0;
	const hold = (d: number) => {
		const was = refs > 0;
		refs += d;
		if (was !== refs > 0) port.ref(refs > 0);
	};

	/** Straight to the guest process (direct.ts), once a program has made DIRECT_AFTER synchronous calls: the area costs a few round trips. */
	const DIRECT_AFTER = 32;
	const mayDirect = !!init.direct && !init.worker;
	let direct: DirectCalls | undefined, syncCalls = 0;
	/** Nothing was posted since the last request the guest answered: a direct call does not overtake anything. */
	let inOrder = false;
	const openDirect = (): void => {
		const { errno, data } = blocking({ t: "direct", id: nextId++ });
		if (errno) return;
		try {
			direct = new DirectCalls(init.direct!, data);
		} catch { /* not in reach: the other way goes on */ }
	};

	const answerWait = new SpinWait();
	/** Post a request and block until the host answers it. */
	const blocking = (message: { t: string; id: number }): Answer => {
		const { id } = message;
		Atomics.store(ctl, 0, 0);
		port.post(message);
		// Not every wake is this answer's. The host stores an answer and then wakes: who saw the answer before
		// it slept may wait for the next one when that wake comes. And a stack overflow can keep a wait from
		// starting, whose answer then comes during this one.
		if (!answerWait.spin(() => Atomics.load(ctl, 0) === id)) {
			for (let seen = Atomics.load(ctl, 0); seen !== id; seen = Atomics.load(ctl, 0)) Atomics.wait(ctl, 0, seen);
			answerWait.slept();
		}
		const errno = ctl[1]!, len = ctl[2]!;
		if (!ctl[3]) return { errno, data: new Uint8Array(init.sab, dataStart, len).slice() };
		// Bigger than the channel: a buffer of the right size, filled by the host.
		const big = new SharedArrayBuffer(8 + len);
		const c2 = new Int32Array(big, 0, 1);
		port.post({ t: "fetch", id, sab: big });
		Atomics.wait(c2, 0, 0);
		return { errno, data: new Uint8Array(big, 8, len).slice() };
	};

	const bridge = {
		sync(op: number, args: Uint8Array): Answer {
			nodeLoader?.before(op, args);
			return loadersBridge.sync(op, args);
		},
		/** Several file system requests with one wait (host.ts). */
		many(requests: [number, Uint8Array][]): Answer[] {
			requests.forEach((r) => nodeLoader?.before(r[0], r[1]));
			return loadersBridge.many(requests);
		},
		/** Without a promise: its methods, and the `then` it looks for in an answer, are the program's to replace. */
		ask(op: number, args: Uint8Array, done: (a: Answer) => void, failed: (e: Error) => void): void {
			nodeLoader?.before(op, args);
			const id = nextId++;
			hold(1);
			pending.set(id, {
				op,
				resolve(a) {
					hold(-1);
					done(a);
				},
				reject(e) {
					hold(-1);
					failed(e);
				},
			});
			inOrder = false;
			requests.add({ id, op, args });
		},
		async: (op: number, args: Uint8Array): Promise<Answer> => new Promise((resolve, reject) => bridge.ask(op, args, resolve, reject)),
	};
	const loadersBridge = {
		sync(op: number, args: Uint8Array): Answer {
			if (!mayDirect || !isDirect(op)) return blocking({ t: "fs", id: nextId++, op, args, sync: true } as any);
			if (!direct && ++syncCalls === DIRECT_AFTER) openDirect();
			// Not before what was posted earlier: that goes by other threads.
			const a = direct && inOrder ? direct.call(op, args) : undefined;
			if (a) return a;
			const other = blocking({ t: "fs", id: nextId++, op: direct ? op | SYNC_FLAG : op, args, sync: true } as any);
			inOrder = true;
			return other;
		},
		many(requests: [number, Uint8Array][]): Answer[] {
			const { errno, data } = blocking({ t: "fsmany", id: nextId++, requests } as any);
			inOrder = true;
			if (errno) return requests.map(() => ({ errno, data }));
			const view = new DataView(data.buffer, data.byteOffset, data.length);
			let at = 0;
			return requests.map(() => {
				const n = view.getUint32(at + 4, true);
				const a = { errno: view.getUint32(at, true), data: data.subarray(at + 8, at + 8 + n) };
				at += 8 + n;
				return a;
			});
		},
	};

	// -- stdio -------------------------------------------------------------
	/** Node's own streams and process (stdio.ts, processbinding.ts), where platform and guest have what they need. A worker thread has the platform's: messages from and to its parent. */
	const isNode = !!plat.nodeLib && !!init.svc && !init.worker && !!init.stdioTypes;
	/** Streams written here, for the others. */
	function simpleStdio() {
		let stdinWaiting = false, stdinRef = true;
		const stdinStream: any = init.worker ? real.stdin : new Readable({
			highWaterMark: 16384,
			read() {
				if (stdinWaiting) return;
				stdinWaiting = true;
				if (stdinRef) hold(1);
				port.post({ t: "stdin" });
			},
		});
		const mkOut = (fd: 1 | 2, tty: boolean) => {
			const w: any = new Writable({
				decodeStrings: true,
				write(chunk: Uint8Array, _e, cb) {
					const copy = new Uint8Array(chunk.length);
					copy.set(chunk);
					port.post({ t: "out", fd, data: copy }, [copy.buffer]);
					cb();
				},
			});
			w.fd = fd;
			w.isTTY = tty;
			w._isStdio = true;
			w.destroySoon = w.destroy;
			w._destroy = (e: Error | null, cb: (e?: Error | null) => void) => cb(e);
			if (tty) {
				w.columns = init.cols || 80;
				w.rows = init.rows || 24;
				w.getWindowSize = () => [w.columns, w.rows];
				w.hasColors = (n = 16) => n <= 256;
				w.getColorDepth = () => 8;
				// tty.WriteStream's cursor movement, which readline does by writing to the stream (npm's progress).
				const readline = plat.require("readline") as any;
				for (const name of ["cursorTo", "moveCursor", "clearLine", "clearScreenDown"]) w[name] = (...a: unknown[]) => readline[name](w, ...a);
			}
			return w;
		};
		if (!init.worker) stdinStream.fd = 0;
		// As Node's: whether waiting for input keeps the process running (terminal UIs turn it off and on).
		const refStdin = (on: boolean) => {
			if (stdinRef !== on && stdinWaiting) hold(on ? 1 : -1);
			stdinRef = on;
			return stdinStream;
		};
		if (!init.worker) Object.assign(stdinStream, { ref: () => refStdin(true), unref: () => refStdin(false), isTTY: init.isTTY.stdin });
		// The terminal is the guest process's: its mode is set there (TTY, op 31; a guest without it answers ENOSYS).
		const ttyMode = (mode: 0 | 1 | 2): void => {
			const a = new Uint8Array(4);
			a[0] = mode;
			bridge.sync(FSOP.TTY, a);
		};
		if (init.isTTY.stdin) {
			stdinStream.isRaw = false;
			stdinStream.setRawMode = function (m: boolean) {
				ttyMode(m ? 1 : 0);
				this.isRaw = !!m;
				return this;
			};
		}
		const stdout: any = init.worker ? real.stdout : mkOut(1, init.isTTY.stdout), stderr: any = init.worker ? real.stderr : mkOut(2, init.isTTY.stderr);
		// Window size changes come once asked for: by raw mode, or a listener for them.
		if (init.isTTY.stdout && !init.worker) {
			const watch = function (this: any, name: string | symbol): void {
				if (name === "resize") ttyMode(2);
			};
			stdout.on("newListener", watch);
		}
		return {
			stdin: stdinStream, stdout, stderr,
			/** What the guest's stdin had; null: it ended. */
			input(data: Uint8Array | null): void {
				stdinWaiting = false;
				if (stdinRef) hold(-1);
				stdinStream.push(data && Buf.from(data.buffer, data.byteOffset, data.length));
			},
			resized(rows: number, cols: number): void {
				for (const w of [stdout, stderr]) {
					if (!w.isTTY) continue;
					w.rows = rows;
					w.columns = cols;
					w.emit("resize");
				}
				proc.emit("SIGWINCH", "SIGWINCH");
			},
		};
	}
	const simple = isNode ? undefined : simpleStdio();

	// -- process -------------------------------------------------------------
	// Its class has this name, which errors and util.inspect() show.
	const proc: any = new (class process extends EventEmitter {})();
	/** What --inspect, --cpu-prof, --heap-prof and NODE_V8_COVERAGE do. */
	let inspector: InspectorBinding | undefined;
	/** The program has the inspector module, its port and `node inspect`. */
	const inspectable = !!init.inspect && !!plat.nodeLib;
	/** "exit", for a process that is not Node's own. What a listener throws is the caller's to deal with. */
	const emitExit = (code: number): void => {
		proc._exiting = true;
		if (code) proc.exitCode = code; // else it stays undefined, if it is
		proc.emit("exit", code);
	};
	const writeErr = (s: string): void => void (isNode ? stdio!.write(2, enc.encode(s)) : init.worker ? simple!.stderr.write(s) : port.post({ t: "out", fd: 2, data: enc.encode(s) }));
	/** The end of a program: what it does before is over. A browser's worker stops here, so nothing may be left to write. */
	let ended = false;
	const quit = (code: number, real_ = true): void => {
		if (!ended) {
			inspector?.finish();
			nodeLoader?.end();
			tracing?.end();
			port.post({ t: "exit", code: code & 0xff });
		}
		ended = true;
		if (real_) (real as any).reallyExit(code);
	};
	/** node:trace_events and --trace-event-categories, once there is something to trace. */
	let tracing: Tracing | undefined;
	/** --trace-exit: who ended the program, or the thread. */
	const traceExit: (code: unknown, by?: Function) => void = (code, by = traceExit) => {
		if (!given("--trace-exit") || ended || (!isNode && proc._exiting)) return;
		const o = { stack: "" };
		Error.captureStackTrace(o, by);
		const { stack } = o;
		writeErr(`(node:${init.pid}${init.worker ? `, thread:${init.worker.threadId}` : ""}) WARNING: Exited the environment with code ${code}\n${stack.slice(stack.indexOf("\n") + 1)}\n`);
	};
	/** A program that is an ES module and waits, at its top level, for what never comes ends with 13. */
	const unsettled = () => void (proc.exitCode ??= 13);
	let waits = false;
	function printError(e: unknown): void {
		const x = e as any;
		let text = x && typeof x === "object" && "stack" in x ? String(x.stack) : `Uncaught ${plat.require("util").inspect(e)}`;
		if (x?.code === "MODULE_NOT_FOUND") text = `node:internal/modules/cjs/loader\n  throw err;\n  ^\n\nError: ${x.message}\n    code: 'MODULE_NOT_FOUND'`;
		writeErr(`${text}\n\nNode.js ${plat.version}\n`);
	}

	const env: Record<string, string> = plat.env?.(init.env, !!init.worker) ?? { ...init.env };
	Object.assign(proc, {
		title: "node", version: plat.version, versions: plat.versions, arch: "arm64", platform: "linux",
		release: { name: "node" }, argv: [] as string[], execArgv: [] as string[], execPath: "/run/kw/bin/node", argv0: init.argv0 ?? "node",
		env, pid: init.pid, ppid: 1, exitCode: undefined, domain: null,
		// How the platform's Node was built, but for the machine.
		config: { ...real.config, variables: { ...real.config?.variables, host_arch: "arm64", target_arch: "arm64" } },
		features: Object.defineProperties({}, { ...Object.getOwnPropertyDescriptors(real.features ?? {}), inspector: { value: inspectable, enumerable: true, configurable: true, writable: true } }),
		stdin: simple?.stdin, stdout: simple?.stdout, stderr: simple?.stderr,
		cwd: () => getCwd(),
		chdir(d: string) {
			permission?.check("fs.read", String(d));
			// In the guest process too: relative paths of fs are resolved there.
			const a = bridge.sync(OP.CHDIR, new Args().str(String(d)).done());
			if (a.errno) {
				const [code, message] = ERRNO[a.errno] ?? [`E${a.errno}`, `error ${a.errno}`];
				throw Object.assign(new Error(`${code}: ${message}, chdir ${cwd} -> '${d}'`), { code, errno: -a.errno, syscall: "chdir", path: cwd, dest: String(d) });
			}
			const real = bridge.sync(OP.REALPATH, new Args().str(".").done());
			cwd = real.errno ? path.resolve(cwd, String(d)) : new TextDecoder().decode(real.data);
		},
		exit(code?: number) {
			traceExit(code ?? proc.exitCode ?? 0);
			proc.off("exit", unsettled);
			if (code !== undefined) proc.exitCode = code;
			if (!proc._exiting) emitExit(proc.exitCode ?? 0);
			quit(proc.exitCode ?? 0, false);
			real.exit(proc.exitCode ?? 0);
		},
		reallyExit(code: number) { real.exit(code); },
		abort() {
			try {
				guest.kill(init.pid, "SIGABRT");
			} catch { /* without the process service: the exit code alone */ }
			real.exit(134);
		},
		kill: (pid: number, sig?: number | string) => guest.kill(pid, sig),
		umask: () => 0o022,
		getuid: () => init.uid, geteuid: () => init.uid, getgid: () => init.gid, getegid: () => init.gid, getgroups: () => [init.gid],
		nextTick: real.nextTick.bind(real),
		hrtime: real.hrtime, uptime: real.uptime.bind(real), memoryUsage: Object.assign(real.memoryUsage.bind(real), { rss: real.memoryUsage.rss }), cpuUsage: real.cpuUsage.bind(real), threadCpuUsage: real.threadCpuUsage?.bind(real),
		resourceUsage: real.resourceUsage.bind(real),
		emitWarning: function emitWarning(...a: unknown[]) {
			const w = loader.internal("internal/process/warning");
			if (w) return w.emitWarning(...a);
			writeErr(`(node:${init.pid}) ${(a[0] as Error)?.name ?? a[1] ?? "Warning"}: ${(a[0] as Error)?.message ?? a[0]}\n`);
		},
		setUncaughtExceptionCaptureCallback(fn: unknown) {
			const { codes } = fsLib!.require("internal/errors") as any;
			if (fn !== null && typeof fn !== "function") throw new codes.ERR_INVALID_ARG_TYPE("fn", ["Function", "null"], fn);
			if (fn && capture) throw new codes.ERR_UNCAUGHT_EXCEPTION_CAPTURE_ALREADY_SET();
			capture = fn as typeof capture;
		},
		hasUncaughtExceptionCaptureCallback: () => capture !== null,
		binding() { throw new Error("process.binding is not supported"); },
		_linkedBinding(name: string) {
			permission?.check("addon", name);
			throw Object.assign(new Error(`No such binding was linked: ${name}`), { code: "ERR_INVALID_MODULE" });
		},
		getBuiltinModule(id: string) {
			(fsLib?.require("internal/validators") as any)?.validateString(id, "id");
			if (SCHEME_ONLY.has(id)) return undefined;
			try {
				return nodeLoader ? nodeLoader.builtin(id) : loader.builtin(id.replace(/^node:/, ""));
			} catch {
				return undefined;
			}
		},
	});
	proc[Symbol.toStringTag] = "process";
	if (init.worker) workerProcess(proc, real, (plat.nodeLib ?? plat.fsLib)!, { exit: (code) => (traceExit(code ?? proc.exitCode ?? 0), proc.off("exit", unsettled)), ended() { inspector?.finish(); tracing?.end(); } });
	proc.hrtime.bigint = real.hrtime.bigint;
	// The platform's path and url ask its process for the directory a relative path starts from: the program's, not the host's.
	real.cwd = () => proc.cwd();
	// Its streams ask whether they are piped to the process's output, which stays open then.
	for (const name of ["stdout", "stderr"] as const) {
		const theirs = real[name] as any;
		let given: any;
		Object.defineProperty(real, name, {
			configurable: true,
			get() {
				const stream = proc[name];
				if (stream === given || stream === theirs || !stream) return stream;
				given = stream;
				// What the platform's worker calls on its own by a symbol still goes to that.
				const symbols = theirs ? Object.getOwnPropertySymbols(Object.getPrototypeOf(theirs)) : [];
				for (let i = 0; i < symbols.length; i++) { // no iterator: a program may have taken Array's away
					const k = symbols[i]!;
					if (!(k in stream) && typeof theirs[k] === "function") stream[k] = theirs[k].bind(theirs);
				}
				return stream;
			},
		});
	}
	// So with what they read of its environment, and the domain they keep for a rejected promise (modules/domain.ts).
	for (const k of ["env", "domain"]) Object.defineProperty(real, k, { configurable: true, enumerable: true, get: () => proc[k], set: (v) => (proc[k] = v) });

	/** process.setUncaughtExceptionCaptureCallback()'s. */
	let capture: ((e: unknown) => void) | null = null;
	/** With --abort-on-uncaught-exception the engine aborts where the error is thrown, whoever listens for it. */
	const abortOn = (e: unknown): void => {
		if (capture || !given("--abort-on-uncaught-exception")) return;
		printError(e);
		proc.abort();
	};
	const die = (e: unknown, code: number) => {
		abortOn(e);
		if (!proc._exiting) {
			try {
				emitExit(code);
			} catch { /* as Node: this error is not told */ }
		}
		printError(e);
		quit(proc.exitCode ?? code, false);
		real.exit(proc.exitCode ?? code);
	};
	/** An error nobody caught, in the order of Node's (lib/internal/process/execution.js, and what C++ does after it). */
	const onUncaught = (e: unknown, origin = "uncaughtException"): void => {
		abortOn(e);
		let handled: unknown;
		try {
			proc.emit("uncaughtExceptionMonitor", e, origin);
			if (capture) {
				capture(e);
				handled = true;
			} else handled = proc.emit("uncaughtException", e, origin);
		} catch (thrown) {
			// Its listener failed: no more of the program's runs.
			proc._exiting = true;
			proc.exitCode = 7;
			return die(thrown, 7);
		}
		if (!handled) die(e, 1);
	};
	const onUnhandled = (reason: unknown, p: Promise<unknown>) => {
		if (proc.emit("unhandledRejection", reason, p)) return;
		onUncaught(reason instanceof Error ? reason : Object.assign(new Error(`This error originated either by throwing inside of an async function without a catch block, or by rejecting a promise which was not handled with .catch(). The promise rejected with the reason "${plat.require("util").inspect(reason)}".`), { code: "ERR_UNHANDLED_REJECTION" }), "unhandledRejection");
	};
	if (!init.worker && !isNode) { // setupProcess() has Node's own
		real.on("uncaughtException", onUncaught);
		real.on("unhandledRejection", onUnhandled);
	}
	if (!init.worker) {
		real.on("exit", (code) => {
			if (!isNode) {
				if (ended) return;
				try {
					emitExit(proc.exitCode ?? code);
				} catch (e) {
					onUncaught(e);
				}
				return quit(proc.exitCode ?? code, false);
			}
			if (waits) code = proc.exitCode ?? 13;
			try {
				proc.emit("exit", code);
			} catch (e) {
				if (!plat.bare) throw e; // to Node, which goes on to its end
				(real as any)._fatalException(e, false);
			}
			quit(proc.exitCode ?? code, false);
		});
		real.on("beforeExit", () => proc.emit("beforeExit", proc.exitCode ?? 0));
	} // else they are the platform's to deal with (workerProcess).
	// What Node's internal modules (lib/_http_*) warn about on the platform's process is the program's.
	if (plat.onWarning) plat.onWarning((...a) => proc.emitWarning(...a));
	else real.on("warning", (w) => proc.emit("warning", w));

	// -- messages from the host -------------------------------------------------
	const answered = (m: { id: number; errno: number; data: Uint8Array; error?: string }): void => {
		const w = pending.get(m.id);
		pending.delete(m.id);
		if (m.error) w?.reject(new Error(m.error));
		else w?.resolve({ errno: m.errno, data: m.data });
	};
	port.onMessage((m) => {
		if (m.t === "svcev" && m.data[4] === EV.WINSIZE && !m.data[0] && !m.data[1] && !m.data[2] && !m.data[3]) {
			const v = new DataView(m.data.buffer, m.data.byteOffset + 5);
			(simple ?? stdio!).resized(v.getUint16(0, true), v.getUint16(2, true));
		} else if (m.t === "fsres") answered(m);
		else if (m.t === "fsresbatch") {
			m.answers.forEach(answered); // (not by the iterator, which is the program's to replace)
		} else if (m.t === "outerr") stdio?.failed(m.fd, m.errno);
		else if (m.t === "stdin") (simple ?? stdio!).input(m.data);
	});

	// A SIGINT that is to stop a script which runs now (node:vm's breakOnSigint, the REPL): no message comes in
	// meanwhile, so the host tells by `ids`.
	if (init.svc && init.ids && init.ids.byteLength > 8) {
		const told = new Int32Array(init.ids);
		let depth = 0, id = 0;
		const came = () => Atomics.load(told, 2) === -1;
		const taken = () => came() && (Atomics.store(told, 2, id), true);
		plat.useInterrupts?.({
			start() {
				if (depth++) return;
				id = guest.svc().alloc({ event() {} });
				Atomics.store(told, 2, id);
				void bridge.async(PROCOP.SIGNAL, new Args().u32(id).u32(SIGNALS.SIGINT!).done());
			},
			stop() {
				const was = taken();
				if (--depth) return was;
				Atomics.store(told, 2, 0);
				guest.svc().free(id);
				return was;
			},
			came,
		});
	}
	// Nothing is waited for yet: the port (which a listener refs) only keeps the worker alive while hold() says so.
	port.ref(false);

	// -- the command line ------------------------------------------------------------
	// A worker's come from its parent; its script or code is in `argv` alone.
	const options = parseOptions(init.worker ? init.worker.execArgv : init.argv, {
		lib: plat.nodeLib ?? plat.fsLib, env, argv0: init.argv0, worker: !!init.worker, inspect: inspectable,
		// Only V8's own help knows, which the host asks (node.ts). For an option Node has none of, which is rare.
		isEngines: plat.engine && ((name) => blocking({ t: "v8option", id: nextId++, name } as any).errno === 0),
		readFile(f) {
			const a = bridge.sync(OP.READFILE, new Args().str(path.posix.resolve(cwd, f)).done());
			return a.errno ? undefined : new TextDecoder().decode(a.data);
		},
	});
	const { given } = options;
	plat.useOptions?.(options.binding());
	/** Node's own module loaders can run here. */
	const loaders = !!plat.nodeLib && env.NODECOMPAT_LOADER !== "own";
	const needs = plat.engine && !options.failed && !init.worker && !init.again ? engineNeeds(options, plat.engine.heapLimit) : undefined;
	// The host ends this worker, and starts one that is as the options say.
	if (needs) return port.post({ t: "again", needs });
	// There may be one from another program's start, which cannot be deleted (Platform.engine).
	if (plat.engine && (given("--expose-gc") || "gc" in globalThis)) (globalThis as any).gc = given("--expose-gc") ? plat.engine.gc() : undefined;
	const traceLimit = given("--stack-trace-limit");
	if (traceLimit >= 0) Error.stackTraceLimit = traceLimit;
	const exposed = !!given("--expose-internals");
	/** What Node does for options right before the program (internal/process/pre_execution). */
	const prepare = () => {
		if (exposed) loader.warm();
		if (given("--frozen-intrinsics") && plat.nodeLib && !nodeLoader) {
			proc.emitWarning("Frozen intristics is an experimental feature and might change at any time", "ExperimentalWarning");
			(plat.nodeLib.require("internal/freeze_intrinsics") as () => void)();
		}
		if (given("--heapsnapshot-signal")) proc.on(given("--heapsnapshot-signal"), () => loader.builtin("v8").writeHeapSnapshot());
	};
	const args = init.worker ? [...init.argv] : options.args;
	const evalCode: string | undefined = init.worker ? (init.worker.doEval ? args.shift() : undefined) : given("--eval");
	proc.execArgv = options.execArgv;
	for (const [k, name, value] of OPTION_PROPERTIES) if (given(name) === value) proc[k] = true;
	if (given("--warnings") !== false && init.env.NODE_NO_WARNINGS !== "1") proc.on("warning", (w: unknown) => loader.internal("internal/process/warning")?.onWarning(w));
	/** SIGUSR1 opens the port, as long as the program does not take it itself. */
	const opensPort = inspectable && !init.worker && !given("--disable-sigusr1");
	if (given("--tls-cipher-list") !== undefined && plat.nodeLib) plat.require("crypto").constants.defaultCipherList = given("--tls-cipher-list");
	/** loader.internal(), which making the loader may come to use already (process.cwd() is made with it). */
	let internalOf: (id: string) => any;
	const deps: ProcessDeps | undefined = plat.nodeLib && init.svc ? {
		lib: plat.nodeLib, init, process: proc, real, bridge, svc: () => guest.svc(), fs: () => fs as any, internal: (id) => internalOf(id),
		cwd: () => cwd, setCwd: (dir) => void (cwd = dir), allow: (scope, resource) => permission?.check(scope, resource), writeErr, quit, traceExit, killed: (signal) => void ((signal === SIGNALS.SIGUSR1 && opensPort) || inspector?.finish()), option: given, hold,
		waiting: function* () { for (const { op } of pending.values()) yield op; },
	} : undefined;
	const bindings = deps && createProcessBindings(deps);
	const TYPES = { file: "FILE", pipe: "PIPE", tcp: "TCP", other: "UNKNOWN" } as const;
	const stdio = deps && createStdio({
		...deps, nextTick: (fn) => real.nextTick(fn), readStdin: () => port.post({ t: "stdin" }),
		output: (fd, args) => port.post({ t: "outfd", op: PROCOP.OUT, fd, args }, [args.buffer as ArrayBuffer]),
		types: [init.isTTY.stdin, init.isTTY.stdout, init.isTTY.stderr].map((tty, i) => (tty ? "TTY" : TYPES[init.stdioTypes?.[i] ?? "other"])),
	}, bindings!);
	if (isNode) setupProcess(deps!, bindings!, stdio!.mainThread);
	/** The modules of --require. */
	let preloading = false;
	const preload = () => {
		preloading = true;
		for (const id of given("--require") ?? []) loader.own!.require(id);
		preloading = false;
	};

	// -- permissions (permission.ts) ---------------------------------------------------
	/** The program: a file, not code of the command line's or stdin's. */
	/** What Node runs instead of a script: internal/main's, or `node inspect`. */
	const runner = init.worker ? undefined : given("--test") ? "test_runner" : given("--watch") ? "watch_mode" : undefined;
	const inspecting = args[0] === "inspect" && evalCode === undefined && !init.worker;
	const script = evalCode === undefined && !runner && args[0] && args[0] !== "-" && !inspecting ? (given("--entry-url") ? args.shift()! : path.posix.resolve(cwd, args.shift()!)) : undefined;
	const permission = fsLib && (given("--permission") || given("--permission-audit")) ? createPermission({
		options, path: path.posix, cwd: getCwd, script, diagnostics: plat.require("diagnostics_channel"),
		isDirectory(p) {
			const a = bridge.sync(OP.STAT, new Args().str(p).u8(1).done());
			return !a.errno && (new DataView(a.data.buffer, a.data.byteOffset).getUint32(0, true) & 0o170000) === 0o040000;
		},
	}) : undefined;
	/** lib's own over it, as process.permission. */
	const allows = () => loader.internal("internal/process/permission");
	if (plat.nodeLib) guardKeyStore(plat.nodeLib, permission);

	if (env.NODE_DEBUG && plat.nodeLib) {
		// What util.debuglog() and Node's own modules write goes to the program's stderr (above), as of its process.
		Object.defineProperty(real, "pid", { value: init.pid });
		(plat.nodeLib.require("internal/util/debuglog") as any).initializeDebugEnv(env.NODE_DEBUG);
	}

	// -- fs ------------------------------------------------------------------------
	// Node's own lib/fs where the platform can run it; the one written here elsewhere, or with
	// NODECOMPAT_FS=own in the environment (to compare the two).
	let untraced: any;
	const nodeFs = fsLib && env.NODECOMPAT_FS !== "own" ? createNodeFs(fsLib, {
		bridge, cwd: getCwd, Buffer: Buf, process: proc, option: given, nextTick: real.nextTick.bind(real), watch: (p, event) => guest.watch(p, event),
		adapt(b) {
			untraced = { open: b.fs.open, writeBuffer: b.fs.writeBuffer, close: b.fs.close };
			if (init.worker) trackFds(b.fs, init.worker, proc, port);
			if (permission) for (const binding of Object.values(b)) guardFs(binding, permission, Buf, real.nextTick.bind(real));
		},
		// fs is there before what loads modules.
		permission: permission && (() => ({ isEnabled: () => allows().isEnabled(), has: (...a: unknown[]) => allows().has(...a) })),
	}) : undefined;
	if (nodeFs && plat.nodeLib) sendFileHandles(plat.nodeLib, nodeFs, (id) => loader.internal(id), port);
	const { fs, promises } = nodeFs ??
		createFs({ bridge, cwd: getCwd, path: path.posix, Buffer: Buf, Readable, Writable });

	// -- processes and the network (guestnet.ts) -----------------------------------
	/** A worker thread tells whose the channel is (workers-host.ts). */
	const nextChannel = init.ids && ((): number => {
		const id = Atomics.add(new Int32Array(init.ids!), 0, 1) + 1;
		if (init.worker) port.post({ t: "wk-chan", id });
		return id;
	});
	const guest = createGuestNet({
		port, bridge, available: !!init.svc, nextId: nextChannel, permission: permission && { check: permission.check, internal: (id) => loader.internal(id) }, hold, plat, process: proc, cwd: getCwd, fs,
		readFile: (f) => { try { return fs.readFileSync(f, "utf8") as string; } catch { return undefined; } },
		unlink: (f) => { try { fs.unlinkSync(f); } catch { /* gone already */ } },
		writeFile: (f, data) => { fs.writeFileSync(f, data); },
		compiled: (name) => loader.compiled(name),
	});

	// -- globals ----------------------------------------------------------------
	(globalThis as any).process = proc;
	(globalThis as any).global = globalThis;
	// fetch on the guest's network (guestnet.ts), not the host's
	{
		const hostFetch = globalThis.fetch;
		let guestFetch: typeof fetch | undefined;
		if (hostFetch) {
			const own = { fetch(input: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1] = undefined) { return (guestFetch ??= guest.fetch(hostFetch))(input, init); } };
			globalThis.fetch = own.fetch as typeof fetch;
		}
	}

	/** Under --watch the parent process watches the files a program loads, those of its worker threads too (internal/watch_mode). */
	const loaded = env.WATCH_REPORT_DEPENDENCIES ? (kind: "require" | "import", name: string): void => {
		if (init.worker) plat.require("worker_threads").parentPort.postMessage({ [`watch:${kind}`]: [name] });
		else proc.send?.({ [`watch:${kind}`]: [name] });
	} : undefined;

	// -- console and modules ---------------------------------------------------------------------
	const loader = createLoader();
	const con = (globalThis as any).console = loader.console()
		?? new (plat.require("console") as typeof import("node:console")).Console({ stdout: proc.stdout, stderr: proc.stderr, ignoreErrors: true });
	function createLoader() {
		const kindOf = (a: Answer) => {
			if (a.errno) return null;
			const mode = new DataView(a.data.buffer, a.data.byteOffset).getUint32(0, true) & 0o170000;
			return mode === 0o040000 ? "dir" : mode === 0o100000 ? "file" : null;
		};
		// As readFileSync(f, "utf8"): a byte order mark stays.
		const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });
		const resolver = createResolver({
			path: path.posix,
			stat: (p) => kindOf(bridge.sync(OP.STAT, new Args().str(p).u8(1).done())),
			// A package.json the program may not read counts for nothing.
			readText: (f) => (permission?.has("fs.read", f) === false && !given("--permission-audit") ? "{}" : fs.readFileSync(f, "utf8") as string),
			// In one request; Node's realpathSync looks at each component.
			realpath: (p) => fs.realpathSync.native(p) as string,
			look: permission ? undefined : (wants) => {
				const answers = bridge.many(wants.flatMap(([p, want]): [number, Uint8Array][] => {
					const arg = new Args().str(p).done();
					return want === "kind" ? [[OP.STAT, new Args().str(p).u8(1).done()]] : want === "text" ? [[OP.READFILE, arg]] : [[OP.READFILE, arg], [OP.REALPATH, arg]];
				}));
				let at = 0;
				return wants.map(([p, want]) => {
					const a = answers[at++]!, real = want === "file" ? answers[at++]! : undefined;
					if (want === "kind") return { kind: kindOf(a) };
					if (!a.errno) return { kind: "file", text: utf8.decode(a.data), real: real && !real.errno ? utf8.decode(real.data) : undefined };
					// Reading tells what it is, but for a file that cannot be read.
					const code = ERRNO[a.errno]?.[0];
					return { kind: code === "ENOENT" || code === "ENOTDIR" ? null : code === "EISDIR" ? "dir" : kindOf(bridge.sync(OP.STAT, new Args().str(p).u8(1).done())) };
				});
			},
			nodePath: () => env.NODE_PATH,
			addons: given("--addons") !== false && (!given("--permission") || !!given("--allow-addons")),
		});
		const resolveFile = (request: string, fromDir: string, fromFile: string): string => resolver.resolve(request, path.posix.resolve(cwd, fromDir), fromFile, "require");

		/** By file name; a program deletes from it to load a file again. */
		const cache: Record<string, any> = Object.create(null);
		class Module {
			id: string; filename: string; path: string; exports: any = {}; loaded = false; children: Module[] = []; paths: string[] = []; parent: Module | null;
			constructor(id: string, parent: Module | null) {
				this.id = id;
				this.filename = id;
				this.path = path.posix.dirname(id);
				this.parent = parent;
			}
			require(id: string) { return makeRequire(this)(id); }
			_compile(src: string, filename: string) {
				if (src.startsWith("#!")) src = "//" + src;
				const fn = compile(src, filename);
				if (mainModule === (this as unknown)) /^/.exec(""); // the program finds RegExp.$1 and the like empty
				return fn.call(this.exports, this.exports, makeRequire(this), this, filename, this.path);
			}
		}
		const wrapperParams = ["exports", "require", "module", "__filename", "__dirname"];
		const compile = (code: string, filename: string): Function =>
			plat.compile ? plat.compile(code, wrapperParams, filename)
				: new Function(...wrapperParams, `${code}\n//# sourceURL=file://${encodeURI(filename)}`);

		// Our own versions of a module get the names they lack from the platform's, so that a named import
		// of one links (an ES module fails as a whole on a missing name); calling a missing function refuses.
		const completed = new Set<unknown>();
		const OURS = ["fs", "fs/promises", "net", "tls", "dns", "dns/promises", "http", "https"];
		function builtin(name: string): any {
			const m = ownBuiltin(name);
			if (!m || completed.has(m) || !OURS.includes(name)) return m;
			completed.add(m);
			const real = plat.require(name);
			for (const k of Object.keys(real)) {
				if (k in m || k.startsWith("_")) continue;
				m[k] = typeof real[k] !== "function" ? real[k]
					: () => { throw Object.assign(new Error(`${name}.${k} is not supported by nodecompat yet`), { code: "ERR_UNSUPPORTED_OPERATION" }); };
			}
			return m;
		}
		function ownBuiltin(name: string): any {
			if (name === "fs") return fs;
			if (name === "fs/promises") return promises;
			if (name === "process") return proc;
			if (name === "console") return con;
			if (name === "os") return deps ? modules!.get(name) : osModule();
			if (name === "tty") return deps ? modules!.get(name) : ttyModule();
			if (name === "module" && !nodeLoader) return ModuleApi;
			if (name === "trace_events" ? !plat.nodeLib || plat.bare : name === "repl" && !plat.nodeLib) return refusedModule(name);
			if (name === "worker_threads" && plat.noWorkers) return workerThreads ??= plat.noWorkers();
			if (isPlatforms(name)) return plat.require(name);
			if (exposed && name.startsWith("internal/")) return internals()?.get(name);
			if ((GUEST_MODULES as readonly string[]).includes(name)) return guest.builtin(name) ?? refuse(name);
			const m = modules?.get(name);
			if (m !== undefined) return m;
			if (REFUSED.has(name)) return refusedModule(name);
			return undefined;
		}
		// Node's own lib/ on the guest (nodemods.ts), where the platform has it.
		const moduleLib = plat.nodeLib ?? plat.fsLib;
		const trace = (internalBinding: (name: string) => any) => tracing ??= createTracing({
			given, process: proc, threadId: init.worker?.threadId ?? 0, threadName: init.worker ? plat.require("worker_threads").threadName : "", inherited: init.worker?.trace,
			files: untraced, fs: nodeFs && { binding: nodeFs.binding, dir: nodeFs.dir }, permission, internal: (id) => loader.internal(id), internalBinding,
		});
		const modules = moduleLib && createNodeModules({
			lib: moduleLib, guestFs: nodeFs, builtin, process: proc, cwd: getCwd, hold, svc: guest.svc, system: () => ({ binding: (name) => bindings?.binding(name), tty: () => (stdio ? stdio.tty() : ttyModule()) }), option: options.option, optionsBinding: options.binding,
			preload, evalString: (code, print) => loader.own!.evalString(code, print), permission,
			atStart: { arch: "arm64", platform: "linux", version: plat.version }, others: [...nodeFs ? [nodeFs.owner] : [], guest.childOwner],
			workerBinding: (native) => createWorkerBinding({ plat, init, proc, cwd: getCwd, port, allowed: () => permission?.check("worker"), trace: () => tracing?.log() }, native),
			traceBinding: (internalBinding) => trace(internalBinding).binding, exposeGc: plat.engine?.exposeGc,
			port, inspect: inspectable,
		}, [...loaders ? [loaderSpec((id) => nodeLoader!.require(id))] : [], ...MODULES.filter((m) => (!m.option || given(m.option)) && (!m.native || plat.nodeLib))]);
		internalOf = (id) => modules?.load(id);
		if (modules && !isNode) Object.defineProperties(proc, processProperties(modules.load, modules.internalBinding));
		/** Whether a module is the platform's own (one that has no `nodeLib` keeps its own of those made here too). */
		const isPlatforms = (name: string) => PASSTHROUGH.has(name) && !(plat.nodeLib && modules?.names.has(name));
		// Node's internal modules and bindings for the program itself.
		let madeInternals: ReturnType<typeof createInternals> | undefined;
		const internals = () => madeInternals ??= modules && createInternals({
			lib: moduleLib, builtin, names: () => (nodeLoader ? nodeLoader.require("module").builtinModules : builtinNames), builtinModule: nodeLoader?.builtinModule, process: proc, bare: plat.bare, inspect: inspectable, preloading: () => nodeLoader?.preloading() ?? preloading, permission: !!given("--permission"), createBlobFromFilePath: nodeFs?.createBlobFromFilePath,
			// (http2 has a binding of files of its own, with more to it.)
			owners: [...nodeFs ? [nodeFs.owner] : [], ...nodeLoader ? [nodeLoader.owner] : [], modules.owner, guest.childOwner],
		});
		if ("navigator" in globalThis && modules) {
			// It tells the machine, which is the guest's.
			const own = { get navigator() { return internals()!.get("internal/navigator").navigator; } };
			Object.defineProperty(globalThis, "navigator", Object.getOwnPropertyDescriptor(own, "navigator")!);
		}
		proc.binding = (name: unknown) => {
			if (!internals()) throw new Error("process.binding is not supported");
			return internals()!.processBinding(name);
		};
		if (given("--pending-deprecation") && moduleLib) proc.binding = (moduleLib.require("internal/util") as any).deprecate(proc.binding, "process.binding() is deprecated. Please use public APIs instead.", "DEP0111");
		// A module that would reach the host: it loads (packages require such modules without using them, as npm does
		// http2), with the platform's data (constants) and every function refusing when called.
		const refusedCache = new Map<string, any>();
		function refusedModule(name: string): any {
			let m = refusedCache.get(name);
			if (m) return m;
			const inspects = name.startsWith("inspector");
			const why = plat.nodeLib ? "supported by nodecompat yet (it would reach the host, not the guest)" : "available on this platform";
			const fail = () => { throw inspects ? Object.assign(new Error(NO_INSPECTOR), { code: "ERR_INSPECTOR_NOT_AVAILABLE" }) : Object.assign(new Error(`Node's '${name}' module is not ${why}`), { code: "ERR_UNSUPPORTED_BUILTIN" }); };
			m = {};
			let real: any = {};
			try {
				real = plat.require(name);
			} catch { /* not on this platform: an empty module */ }
			const scope = name === "wasi" ? "wasi" : inspects ? "inspector" : undefined;
			for (const k of Object.keys(real)) m[k] = typeof real[k] === "function" ? Object.defineProperty(function (this: unknown) { return scope && permission?.check(scope), fail(); }, "name", { value: k }) : real[k];
			if (inspects) {
				// Whether a debugger is there is asked by programs that need none. The engine's console and the like are not given.
				m.url = () => undefined;
				for (const k of Object.keys(real)) if (typeof real[k] !== "function") m[k] = Object.fromEntries(Object.keys(real[k]).map((f) => [f, fail]));
			}
			if (name === "cluster") Object.assign(m, { isPrimary: true, isMaster: true, isWorker: false, workers: {} });
			refusedCache.set(name, m);
			return m;
		}
		const refuse = (name: string) => { throw Object.assign(new Error(`Node's '${name}' module is not supported by nodecompat yet (it would reach the host, not the guest)`), { code: "ERR_UNSUPPORTED_BUILTIN" }); };
		let osCache: any, ttyCache: any, workerThreads: any;
		const osModule = () => osCache ??= (() => {
			const o = plat.require("os");
			const home = env.HOME ?? (init.uid === 0 ? "/root" : "/");
			return {
				...o,
				arch: () => "arm64", platform: () => "linux", type: () => "Linux", machine: () => "aarch64", endianness: () => "LE",
				hostname: () => env.HOSTNAME ?? "unkernel", homedir: () => home, tmpdir: () => (env.TMPDIR ?? "/tmp").replace(/(.)\/$/, "$1"),
				EOL: "\n", devNull: "/dev/null",
				networkInterfaces: () => guestInterfaces(bridge),
				userInfo: () => ({ uid: init.uid, gid: init.gid, username: env.USER ?? env.LOGNAME ?? (init.uid === 0 ? "root" : "user"), homedir: home, shell: env.SHELL ?? "/bin/sh" }),
			};
		})();
		const ttyModule = () => ttyCache ??= { ...plat.require("tty"), isatty: (fd: number) => !!([init.isTTY.stdin, init.isTTY.stdout, init.isTTY.stderr] as boolean[])[fd] };
		const common = {
		/** A program with --expose-internals may put its own functions in the prototypes of Array, RegExp and the like: load what a warning needs before. */
		warm(): void {
			modules?.load("internal/process/warning");
			modules?.load("internal/options").getOptionValue("--warnings");
		},
		/** An internal module of Node's lib/, on the guest (nodemods.ts). */
		internal: (id: string): any => modules?.load(id),
		/** A public module that is Node's own lib/ on the guest. */
		compiled: (name: string): any => modules?.get(name),
		/** The global console, as Node's bootstrap makes it. */
		console(): any {
			const c = modules?.load("internal/console/global");
			if (!c) return undefined;
			c[modules!.load("internal/console/constructor").kBindStreamsLazy](proc);
			// The engine's inspector hears it too, where there is one for the program.
			if (inspectable) modules!.load("internal/util/inspector").wrapConsole(c);
			// What only the engine's has (createTask, profile, ...).
			for (const [k, v] of Object.entries(console)) if (typeof v === "function") c[k] ??= v;
			return c;
		},
		};
		// Node's own loaders where the platform can run them; the one written here elsewhere, or with
		// NODECOMPAT_LOADER=own in the environment (to compare the two).
		if (loaders) {
			nodeLoader = createNodeLoader({
				lib: plat.nodeLib!, path: path.posix, arch: real.arch, stderr: writeErr, ...loadersBridge, load: modules!.load, builtin, process: proc, option: options.option,
				missing: (name) => (/^(_stream_.+|sys|sea)$/.test(name) ? plat.require(name) : refusedModule(name)),
			});
			return { ...common, builtin: nodeLoader.builtin, own: undefined };
		}
		const builtinNames = [...PASSTHROUGH, "fs", "fs/promises", "process", "os", "tty", "module", ...GUEST_MODULES, ...REFUSED, ...modules?.names ?? []].filter((n, i, all) => !n.startsWith("_") && all.indexOf(n) === i).sort((a, b) => Number(SCHEME_ONLY.has(a)) - Number(SCHEME_ONLY.has(b)) || (a < b ? -1 : 1)).map((n) => (SCHEME_ONLY.has(n) ? `node:${n}` : n));
		/** How a file becomes a module, by its extension: a program can put its own in (require.extensions). */
		const extensions: Record<string, (m: Module, filename: string) => void> = Object.assign(Object.create(null), {
			".js"(m: Module, filename: string) {
				let src = sourceOf(filename);
				if (src.charCodeAt(0) === 0xfeff) src = src.slice(1);
				const isEsm = esm ? esm.formatOf(filename, () => src) === "module" : filename.endsWith(".mjs") || (!filename.endsWith(".cjs") && nearestType(filename) === "module");
				resolver.ahead(false);
				if (isEsm) {
					if (!plat.requireEsm) throw Object.assign(new Error(`ES modules are not supported on this platform: ${filename}`), { code: "ERR_REQUIRE_ESM" });
					try {
						m.exports = plat.requireEsm(filename);
					} catch (e: any) {
						if (e?.code === "ERR_REQUIRE_ASYNC_MODULE") {
							const stack: string[] = [];
							for (let p = m.parent; p && !stack.includes(p.filename); p = p.parent) stack.push(p.filename);
							e.requireStack = stack;
						}
						throw e;
					}
				} else m._compile(src, filename);
			},
			".json"(m: Module, filename: string) {
				const text = sourceOf(filename).replace(/^\ufeff/, "");
				resolver.ahead(false);
				try {
					m.exports = JSON.parse(text);
				} catch (e) {
					(e as Error).message = `${filename}: ${(e as Error).message}`;
					throw e;
				}
			},
			".node"(_m: Module, filename: string) {
				throw Object.assign(new Error(`Native addons cannot run on the host's engine: ${filename}`), { code: "ERR_DLOPEN_FAILED" });
			},
		});
		const OWN_EXTENSIONS = new Set(Object.values(extensions));
		function extensionOf(filename: string): string {
			const name = path.posix.basename(filename);
			for (let i = name.indexOf(".", 1); i > 0; i = name.indexOf(".", i + 1)) if (extensions[name.slice(i)]) return name.slice(i);
			return ".js";
		}
		// What `new Module()` gives, as npm's init does to run a file of questions.
		const CjsModule = Module;
		const ModuleApi: any = Object.assign(function Module(id = "", parent: any = null) { return new CjsModule(id, parent); }, {
			_resolveFilename: (request: string, parent?: { filename: string }) => makeRequire(parent as any ?? new CjsModule(path.posix.join(cwd, "noop.js"), null)).resolve(request),
			builtinModules: builtinNames,
			isBuiltin: (n: string) => builtinNames.includes(n) || (n.startsWith("node:") && builtinNames.includes(n.slice(5))),
			createRequire: (f: string | URL) => {
				let file = typeof f === "string" ? (f.startsWith("file:") ? decodeURIComponent(new URL(f).pathname) : f) : decodeURIComponent(f.pathname);
				if (file.endsWith("/")) file += "noop.js";
				return makeRequire(new Module(file, null));
			},
			_cache: cache, _extensions: extensions, Module,
			/** What NODE_PATH and the home directory add to the places require() looks in. */
			globalPaths: [...(env.NODE_PATH ?? "").split(":").filter(Boolean), ...env.HOME ? [`${env.HOME}/.node_modules`, `${env.HOME}/.node_libraries`] : [], "/run/kw/lib/node"],
			_resolveLookupPaths(request: string, parent?: any): string[] | null {
				if (ModuleApi.isBuiltin(request)) return null;
				if (!/^\.\.?(\/|$)/.test(request)) return [...parent?.paths ?? [], ...ModuleApi.globalPaths];
				return parent?.id && parent.filename ? [path.posix.dirname(parent.filename)] : ["."];
			},
			// The node_modules directories above a directory, nearest first (npm's init asks).
			_nodeModulePaths: (from: string) => {
				const dirs: string[] = [];
				for (let d = path.posix.resolve(cwd, from); ; d = path.posix.dirname(d)) {
					if (path.posix.basename(d) !== "node_modules") dirs.push(path.posix.join(d, "node_modules"));
					if (d === "/") return dirs;
				}
			},
		});
		ModuleApi.Module = ModuleApi;
		ModuleApi.prototype = CjsModule.prototype;
		// The rest of node:module, so that a named import of it links (an ES module fails as a whole on a
		// missing name). The compile cache is only an optimization: off, quietly. Others refuse when called.
		Object.assign(ModuleApi, { enableCompileCache: () => ({ status: 3 }), getCompileCacheDir: () => undefined, flushCompileCache: () => {}, syncBuiltinESMExports: () => {}, findSourceMap: () => undefined });
		const realModule = plat.require("module");
		for (const k of Object.keys(realModule)) {
			if (k in ModuleApi || ["length", "name", "prototype"].includes(k)) continue;
			ModuleApi[k] = typeof realModule[k] !== "function" ? (k.startsWith("_") || k === "globalPaths" ? undefined : realModule[k])
				: () => { throw Object.assign(new Error(`module.${k} is not supported by nodecompat yet`), { code: "ERR_UNSUPPORTED_OPERATION" }); };
		}

		const { readFileSync } = fs;
		const sourceOf = (filename: string): string => resolver.seenText(filename) ?? (fs.readFileSync(filename, "utf8") as string);
		function load(filename: string, parent: Module | null, isMain = false): Module {
			const hit = cache[filename];
			if (hit) {
				resolver.ahead(false);
				return hit;
			}
			loaded?.("require", filename);
			const m = new Module(filename, parent);
			if (isMain) {
				m.id = ".";
				mainModule = proc.mainModule = m;
			}
			cache[filename] = m;
			parent?.children.push(m);
			try {
				const how = extensions[extensionOf(filename)]!;
				if (!OWN_EXTENSIONS.has(how)) resolver.ahead(false);
				how(m, filename);
			} catch (e) {
				resolver.ahead(false);
				delete cache[filename];
				throw e;
			}
			m.loaded = true;
			return m;
		}
		const nearestType = (file: string) => resolver.typeOf(file);
		function makeRequire(m: Module) {
			const req: any = (id: string) => {
				if (typeof id !== "string") throw Object.assign(new TypeError(`The "id" argument must be of type string. Received ${id === null ? "null" : typeof id}`), { code: "ERR_INVALID_ARG_TYPE" });
				const bare = id.startsWith("node:") ? id.slice(5) : id;
				const b = SCHEME_ONLY.has(id) ? undefined : builtin(bare);
				if (b !== undefined) {
					/^/.exec(""); // as in _compile
					return b;
				}
				if (id.startsWith("node:")) throw Object.assign(new Error(`No such built-in module: ${id}`), { code: "ERR_UNKNOWN_BUILTIN_MODULE" });
				// Not where the program has put its own readFileSync() in place: modules are read with that, as Node does.
				resolver.ahead(fs.readFileSync === readFileSync);
				let file: string;
				try {
					file = resolveFile(id, m.path, m.filename);
				} catch (e) {
					resolver.ahead(false);
					throw e;
				}
				return load(file, m).exports; // turns it off once it has the source
			};
			req.resolve = (id: string) => (ModuleApi.isBuiltin(id) ? id : resolveFile(id, m.path, m.filename));
			req.cache = cache;
			req.main = mainModule;
			req.extensions = extensions;
			return req;
		}
		let mainModule: Module | undefined;
		// ES modules: the platform's engine asks esm.ts's hooks, which answer from the guest; wrappers of CommonJS files and of builtins call back into this loader.
		// A platform with its own ESM engine also looks at files in batches and keeps what it made of them.
		const files = permission ? undefined : plat.useModuleFiles && createModuleFiles({
			path: path.posix, bridge, resolver, fs, env, uid: init.uid,
			main: () => proc.argv[1],
			later: (ms, fn) => {
				const timers = plat.require("timers") as typeof import("node:timers");
				const timer = timers.setTimeout(fn, ms);
				timer.unref();
				return () => timers.clearTimeout(timer);
			},
			atExit: (fn) => void proc.on("exit", fn),
		});
		const esm = plat.registerHooks ? createEsm({
			path: path.posix, resolver, cwd: getCwd,
			loaded: loaded && ((url) => loaded("import", url)),
			readSource: (f) => files?.take(f) ?? (fs.readFileSync(f, "utf8") as string),
			isNativeBuiltin: (n) => n !== "console" && isPlatforms(n),
			builtin,
			checkCjs: (src, f) => void compile(src.startsWith("#!") ? "//" + src : src, f),
		}) : undefined;
		if (esm) {
			Object.defineProperty(globalThis, CJS_KEY, { value: (f: string) => load(f, null).exports });
			Object.defineProperty(globalThis, BUILTIN_KEY, { value: (n: string) => builtin(n) });
			plat.registerHooks!(esm.hooks);
			if (files) plat.useModuleFiles!(files);
		}
		/** An ES module that is the program's own, not another's import, did not load. */
		const failed = (e: unknown, p: Promise<unknown>): void => {
			if (init.worker || isNode) throw e; // an unhandled rejection: the platform tells the parent, or process
			onUnhandled(e, p);
		};
		function importMain(url: string): void {
			const p = plat.importEsm!(url);
			waits = isNode;
			if (!isNode) proc.on("exit", unsettled);
			const settled = () => {
				waits = false;
				proc.off("exit", unsettled);
			};
			p.then(settled, settled);
			p.catch((e) => failed(e, p));
		}
		/** What the command line names resolves from the working directory. */
		const base = path.posix.join(cwd, "[eval]");
		return {
			...common, builtin,
			own: {
				failed, importMain,
				require: (id: string) => makeRequire(new Module(base, null))(id),
				async import(id: string) {
					if (!esm || !plat.importEsm) throw new Error("ES modules are not supported on this platform");
					return plat.importEsm(esm.hooks.resolve(id, { parentURL: fileUrl(base), conditions: ["node", "import"] }, (url) => ({ url })).url);
				},
				main(id: string) {
					if (!modules) throw Object.assign(new Error(`Node's internal/main/${id} is not on this platform`), { code: "ERR_UNSUPPORTED_BUILTIN" });
					modules.load(`internal/main/${id}`);
				},
				/** --check: a file's syntax, or that of the code on stdin. */
				check(file: string | undefined, code?: string) {
					const name = file === undefined ? "[stdin]" : resolveFile(file, "/", file);
					const text = code ?? (fs.readFileSync(name, "utf8") as string), source = text.startsWith("#!") ? `//${text}` : text;
					const module = esm && (file === undefined ? given("--input-type") === "module" || esm.isModule(source, name) : esm.formatOf(name) === "module");
					if (module) plat.checkEsm?.(fileUrl(name), text);
					else compile(source, name);
				},
				runMain(file: string) {
					let abs: string;
					try {
						abs = resolveFile(file, "/", file);
					} catch (e) {
						// The main program is nobody's require: no "Require stack".
						if ((e as any)?.code === "MODULE_NOT_FOUND") Object.assign(e as Error, { message: `Cannot find module '${file}'`, requireStack: [] });
						throw e;
					}
					if (esm && plat.importEsm && esm.formatOf(abs) === "module") {
						importMain(fileUrl(abs));
					} else load(abs, null, true);
				},
				evalString(code: string, print: boolean, name = "[eval]") {
					const m = new Module(path.posix.join(cwd, name), null);
					m.paths = [];
					const req = makeRequire(m);
					const g = globalThis as any;
					const before = g.module; // the REPL's, with -i
					g.require = req;
					g.module = m;
					g.exports = m.exports;
					g.__filename = name;
					g.__dirname = ".";
					/^/.exec("");
					const r = plat.runScript ? plat.runScript(code, name) : (0, eval)(code);
					if (before) g.module = before;
					if (!print) return;
					// A promise is shown as it is in the end.
					const show = () => con.log(r);
					proc.on("exit", show);
					proc.once("beforeExit", () => {
						show();
						proc.off("exit", show);
					});
				},
				/** Run it as an ES module if --input-type says so or it can be nothing else; false: it is a script. */
				evalModule(code: string): boolean {
					const type = given("--input-type");
					if (!esm || !plat.importEsm || (type ? type !== "module" : !esm.isModule(code, base))) return false;
					const url = fileUrl(path.posix.join(cwd, "[eval1]"));
					esm.give(url, code);
					importMain(url);
					return true;
				},
				/** `node -e`: the built-in modules are there by their names, and crypto is the module, not the global. */
				evalOption(code: string, print: boolean) {
					modules?.load("internal/modules/helpers").addBuiltinLibsToObject(globalThis, "<eval>");
					if (/\bcrypto\b/.test(code)) code = print ? `let crypto=require("node:crypto");{${code}}` : `(crypto=>{{${code}}})(require('node:crypto'))`;
					this.evalString(code, print);
				},
			},
		};
	}

	if (inspectable && !isNode) {
		inspectorProcess(proc, { option: options.option, load: () => loader.internal("internal/nodecompat/inspector"), kill: (pid, sig) => void guest.kill(pid, sig) });
	}

	// -- go ----------------------------------------------------------------------------
	if (env.NODE_UNKERNEL_IPC) {
		const ipc = env.NODE_UNKERNEL_IPC;
		delete env.NODE_UNKERNEL_IPC;
		guest.ipcChild(ipc);
	}
	if (env.NODE_CHANNEL_FD && !init.worker) {
		const fd = parseInt(env.NODE_CHANNEL_FD, 10), mode = env.NODE_CHANNEL_SERIALIZATION_MODE || "json";
		delete env.NODE_CHANNEL_FD;
		delete env.NODE_CHANNEL_SERIALIZATION_MODE;
		guest.forkChild(fd, mode);
	}
	const guarded = (fn: () => void): void => {
		try {
			fn();
		} catch (e) {
			if (init.worker) throw e; // the platform tells the parent
			if (isNode) (real as any)._fatalException(e, false);
			else onUncaught(e);
		}
	};
	const NODE = proc.execPath;
	if (options.message) writeErr(options.message);
	if (options.failed) return quit(options.failed, isNode);
	if (!inspectable && !init.worker && !given("--version")) {
		const asked = inspecting ? "node inspect" : ["--inspect-brk", "--inspect-wait", "--inspect-brk-node", "--inspect", "--cpu-prof", "--heap-prof"].find((name) => given(name));
		if (asked) {
			writeErr(`${NODE}: ${asked}: ${NO_INSPECTOR}\n`);
			return quit(9, isNode);
		}
	}
	if (given("--version") && !init.worker) {
		proc.stdout.write(`${plat.version}\n`);
		return quit(0, isNode);
	}
	if (given("--run") !== undefined && !init.worker) {
		const dashes = init.argv.indexOf("--");
		return runTask(given("--run"), dashes < 0 ? [] : init.argv.slice(dashes + 1), {
			fs, path: path.posix, spawn: loader.builtin("child_process").spawn, cwd, env: init.env, writeErr, exit: (code) => proc.exit(code),
		});
	}
	/** Of a thread of lib/'s own, which deals with --require and the like itself. */
	let internalMain: (() => void) | undefined;
	if (init.worker) {
		const { receiveMessageOnPort, parentPort } = plat.require("worker_threads") as typeof import("node:worker_threads");
		const w: WorkerData = receiveMessageOnPort(init.worker.data as any)!.message;
		init.worker.data.close();
		loader.internal("internal/worker").assignEnvironmentData(w.environmentData);
		loader.internal("internal/worker/messaging").setupMainThreadPort(w.mainThreadPort);
		if (init.worker.doEval === "internal") internalMain = () => {
			if (!nodeLoader || !/^internal\/modules\//.test(evalCode!)) return loader.internal(evalCode!)(w.workerData, parentPort);
			prepare();
			nodeLoader.startWorker("internal", evalCode!, w.workerData, parentPort);
		};
		else Object.assign(loader.builtin("worker_threads"), { parentPort, workerData: w.workerData });
	}
	proc.argv = [NODE, ...(script !== undefined ? [script] : init.worker?.doEval === "classic" ? ["[worker eval]"] : []), ...args];
	const terminal = script === undefined && evalCode === undefined && !args.length && init.isTTY.stdin;
	const repl = script === undefined && !init.worker && (terminal || !!given("--interactive"));
	const { own } = loader;
	if (script !== undefined && env.NODE_UNIQUE_ID && !init.worker) {
		// A worker of node:cluster (as lib's initializeClusterIPC).
		loader.builtin("cluster")._setupWorker();
		delete env.NODE_UNIQUE_ID;
	}
	// The platform's util.parseArgs() reads its process's, and takes the second for a script: it does not know of --eval.
	Object.defineProperty(real, "argv", { configurable: true, enumerable: true, get: () => (given("--eval") !== undefined && Array.isArray(proc.argv) ? [proc.argv[0], "", ...proc.argv.slice(1)] : proc.argv), set: (v) => (proc.argv = v) });
	const main = () => {
		prepare();
		if (init.worker?.doEval === "data-url") own!.importMain(evalCode!);
		else if (repl && plat.nodeLib) loader.internal("internal/main/repl");
		else if (repl) {
			writeErr("node: no script given (the interactive REPL is not available on this platform)\n");
			quit(9, isNode);
		}
		else if (evalCode !== undefined) {
			if (init.worker) own!.evalString(evalCode, false, "[worker eval]");
			else if (given("--print") || !own!.evalModule(evalCode)) own!.evalOption(evalCode, !!given("--print"));
		} else if (script !== undefined) given("--check") ? own!.check(script) : own!.runMain(script);
		else {
			// `node -`, or `node` with a stdin that is not a terminal: the script is stdin's, run like -e.
			const chunks: Uint8Array[] = [];
			proc.stdin.on("data", (c: Uint8Array) => chunks.push(c));
			proc.stdin.once("end", () => guarded(() => {
				const code = Buf.concat(chunks).toString("utf8");
				if (given("--check")) own!.check(undefined, code);
				else if (given("--print") || !own!.evalModule(code)) own!.evalString(code, !!given("--print"), "[stdin]");
			}));
		}
	};
	guarded(() => {
		if (plat.nodeLib && !plat.bare && (given("--trace-event-categories") || init.worker?.trace)) {
			if (given("--trace-event-categories")) loader.internal("internal/util/debuglog").initializeDebugEnv(env.NODE_DEBUG);
			loader.internal("internal/trace_events_async_hooks"); // asks for the binding, in any thread
			tracing!.start();
		}
		if (permission) setupPermission(proc, options, loader.builtin("path"), fsLib!, allows());
		else if (given("--allow-fs-read") || given("--allow-fs-write")) {
			throw new ((fsLib!.require("internal/errors") as any).codes.ERR_MISSING_OPTION)("--permission");
		}
		if (inspectable && wanted(given, env)) (inspector = loader.internal("internal/nodecompat/inspector") as InspectorBinding).start();
		if (opensPort) {
			const { binding } = loader.internal("internal/nodecompat/inspector") as InspectorBinding;
			const id = guest.svc().alloc({ event(kind) { if (kind === EV.DATA && !proc.listenerCount("SIGUSR1") && !binding.isEnabled()) binding.open(); } });
			void bridge.async(PROCOP.SIGNAL, new Args().u32(id).u32(SIGNALS.SIGUSR1!).done());
		}
		if (!inspectable && env.NODE_V8_COVERAGE && !init.worker) proc.emitWarning("The inspector is disabled, coverage could not be collected", "Warning"); // as Node does
		if (internalMain) return internalMain();
		if (nodeLoader) prepare();
		// Node's own scripts for each way to start, which see to --require, --import and the rest.
		if (nodeLoader && init.worker) return nodeLoader.startWorker(init.worker.doEval as Exclude<WorkerInit["doEval"], "internal">, script ?? evalCode!);
		if (nodeLoader) return void loader.internal(`internal/main/${given("--help") ? "print_help" : inspecting ? "inspect" : runner ?? (repl ? "repl" : given("--check") ? "check_syntax" : evalCode !== undefined ? "eval_string" : script !== undefined ? "run_main_module" : "eval_stdin")}`);
		if (given("--help") && plat.nodeLib) return own!.main("print_help");
		if (runner) return own!.main(runner);
		preload();
		const imports: string[] = given("--import") ?? [];
		if (!imports.length) return main();
		const p = (async () => {
			for (const id of imports) await own!.import(id);
			guarded(main);
		})();
		p.catch((e) => own!.failed(e, p));
	});
}
