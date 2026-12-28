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

import { createFs, type Answer } from "./guestfs.ts";
import { createNodeFs } from "./nodefs.ts";
import { createGuestNet, GUEST_MODULES } from "./guestnet.ts";
import { gather, Args, ERRNO, OP } from "./protocol.ts";
import { BUILTIN_KEY, CJS_KEY, createEsm, fileUrl, type Hooks } from "./esm.ts";
import { createModuleFiles, type ModuleFiles } from "./modfiles.ts";
import { createResolver } from "./resolve.ts";
import { EV, FSOP } from "./svc.ts";
import { createWorkerThreads, type WorkerInit } from "./workers.ts";

/** What the host sends first (host.ts). */
export interface InitMessage {
	t: "init";
	argv: string[];
	env: Record<string, string>;
	cwd: string;
	pid: number; uid: number; gid: number;
	isTTY: { stdin: boolean; stdout: boolean; stderr: boolean };
	rows: number; cols: number;
	/** The channel for blocking calls: 16 bytes of Int32 control, then the data. */
	sab: SharedArrayBuffer;
	/** The guest's kwcmd has the process and socket service (svc.ts). */
	svc?: boolean;
	/** Set for a worker the program started with worker_threads (workers.ts). */
	worker?: WorkerInit;
}

export interface Port {
	post(msg: unknown, transfer?: Transferable[]): void;
	onMessage(cb: (msg: any) => void): void;
	/** The port keeps the worker alive while something waits for an answer. */
	ref(on: boolean): void;
}

/** The platform's modules the runtime builds on. */
export interface Platform {
	/** Node's own lib/ sources and internals, where the platform has them (nodelib.ts). */
	nodeLib?: import("./nodelib.ts").NodeLib;
	/** Node's own lib/ for nodefs.ts alone, where there is no `nodeLib` (a platform that cannot run Node's http). */
	fsLib?: import("./nodelib.ts").NodeLib;
	require(name: string): any;
	/** Compile a function body (vm.compileFunction where there is one). */
	compile?: (code: string, params: string[], filename: string) => Function;
	/** The platform's own process: exit and exit events, nextTick, hrtime. */
	process: NodeJS.Process;
	version: string;
	versions: Record<string, string>;
	/** ES modules (esm.ts): install synchronous resolve/load hooks into the platform's own ESM engine. */
	registerHooks?: (hooks: Hooks) => void;
	/** For such an engine: the guest's files in batches, and a place for its cache (modfiles.ts). */
	useModuleFiles?: (files: ModuleFiles) => void;
	/** `import(url)` for the main program, and `require(file)` for an ES module (the engine's own require(esm)). */
	importEsm?: (url: string) => Promise<unknown>;
	requireEsm?: (file: string) => any;
	/** Run a classic script so that import() inside it works (vm.Script with the default loader). */
	runScript?: (code: string, filename: string) => unknown;
	/** node:worker_threads of a platform that cannot start workers: the main thread's side of it. */
	noWorkers?: () => unknown;
	/** node:tls, where the platform has none that works on the guest's sockets (web/tls.ts). */
	tls?: (deps: { fs: any; spawn(file: string, args: string[], options: object): any; env(): Record<string, string | undefined> }) => any;
	/** worker_threads: where the platform's worker runs this runtime (the program's Workers start it; workers.ts). */
	workerEntry?: string | URL;
}

/** Modules that are the platform's as they are: they do not touch what belongs to the guest. */
const PASSTHROUGH = new Set([
	"assert", "assert/strict", "async_hooks", "buffer", "constants", "crypto", "diagnostics_channel", "events", "path", "path/posix", "path/win32",
	"perf_hooks", "punycode", "querystring", "readline", "readline/promises", "stream", "stream/promises", "stream/web", "stream/consumers",
	"string_decoder", "timers", "timers/promises", "url", "util", "util/types", "vm", "zlib", "sys", "v8", "console",
]);
/** Modules that would reach the platform's own machine instead of the guest: refused until they are implemented against the guest. */
const REFUSED = new Set([
	"cluster", "dgram", "http2", "inspector", "repl", "trace_events",
	"wasi", "worker_threads", "domain",
]);

export function run(hostPort: Port, init: InitMessage, plat: Platform): void {
	const path = plat.require("path") as typeof import("node:path");
	const { EventEmitter } = plat.require("events") as typeof import("node:events");
	const { Readable, Writable } = plat.require("stream") as typeof import("node:stream");
	const { Buffer: Buf } = plat.require("buffer") as typeof import("node:buffer");
	const real = plat.process;
	const enc = new TextEncoder();

	let cwd = init.cwd || "/";

	// Asynchronous file system requests made in one turn go together, and before anything else that is posted after them.
	const requests = gather<{ id: number; op: number; args: Uint8Array }>((all) =>
		hostPort.post(all.length > 1 ? { t: "fsbatch", requests: all } : { t: "fs", ...all[0], sync: false }));
	const port: Port = {
		...hostPort,
		post(m, t) {
			requests.flush();
			hostPort.post(m, t);
		},
	};

	// -- the bridge to the guest's file system service -----------------------
	const ctl = new Int32Array(init.sab, 0, 4);
	const dataStart = 16;
	let nextId = 1;
	const pending = new Map<number, { resolve: (a: Answer) => void; reject: (e: Error) => void }>();
	let refs = 0;
	const hold = (d: number) => {
		const was = refs > 0;
		refs += d;
		if (was !== refs > 0) port.ref(refs > 0);
	};

	/** Post a request and block until the host answers it. */
	const blocking = (message: { t: string; id: number }): Answer => {
		const { id } = message;
		Atomics.store(ctl, 0, 0);
		port.post(message);
		Atomics.wait(ctl, 0, 0);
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
		sync: (op: number, args: Uint8Array): Answer => blocking({ t: "fs", id: nextId++, op, args, sync: true } as any),
		/** Several file system requests with one wait (host.ts, not through a worker thread's workers-host.ts). */
		many(requests: [number, Uint8Array][]): Answer[] {
			const { errno, data } = blocking({ t: "fsmany", id: nextId++, requests } as any);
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
		async(op: number, args: Uint8Array): Promise<Answer> {
			const id = nextId++;
			hold(1);
			return new Promise<Answer>((resolve, reject) => {
				pending.set(id, { resolve, reject });
				requests.add({ id, op, args });
			}).finally(() => hold(-1));
		},
	};

	// -- stdio -------------------------------------------------------------
	let stdinWaiting = false, stdinRef = true;
	const stdinStream: any = new Readable({
		highWaterMark: 16384,
		read() {
			// A worker of the program has no stdin of the guest's, only what its parent writes to worker.stdin.
			if (init.worker) {
				if (!init.worker.stdin) this.push(null);
				else (init.worker.stdio as any).ref?.();
				return;
			}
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
				// A worker's output goes to its parent when the parent asked for streams (worker.stdout), else to the guest like the program's own.
				if (init.worker && (fd === 1 ? init.worker.stdout : init.worker.stderr)) init.worker.stdio.postMessage({ t: "out", fd, data: copy }, [copy.buffer]);
				else port.post({ t: "out", fd, data: copy }, [copy.buffer]);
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
	stdinStream.fd = 0;
	// As Node's: whether waiting for input keeps the process running (terminal UIs turn it off and on).
	const refStdin = (on: boolean) => {
		if (stdinRef !== on && stdinWaiting) hold(on ? 1 : -1);
		stdinRef = on;
		return stdinStream;
	};
	stdinStream.ref = () => refStdin(true);
	stdinStream.unref = () => refStdin(false);
	stdinStream.isTTY = init.isTTY.stdin;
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
	const stdout = mkOut(1, init.isTTY.stdout), stderr = mkOut(2, init.isTTY.stderr);
	// Window size changes come once asked for: by raw mode, or a listener for them.
	if (init.isTTY.stdout && !init.worker) {
		const watch = function (this: any, name: string | symbol): void {
			if (name === "resize") ttyMode(2);
		};
		stdout.on("newListener", watch);
	}

	// -- process -------------------------------------------------------------
	class Process extends EventEmitter {}
	const proc: any = new Process();
	let exiting = false;
	function finish(code: number): void {
		if (exiting) return;
		exiting = true;
		proc.exitCode = code;
		try {
			proc.emit("exit", code);
		} catch (e) {
			printError(e);
			code = 7;
		}
		port.post({ t: "exit", code: (proc.exitCode ?? code) & 0xff });
		if (init.worker) {
			real.exitCode = (proc.exitCode ?? code) & 0xff;
			init.worker.stdio.postMessage({ t: "end" });
		}
	}
	const writeErr = (s: string) => port.post({ t: "out", fd: 2, data: enc.encode(s) });
	function printError(e: unknown): void {
		const x = e as any;
		let text = x && typeof x === "object" && "stack" in x ? String(x.stack) : `Uncaught ${plat.require("util").inspect(e)}`;
		if (x && typeof x === "object" && x.code && !text.includes(x.code)) text += "";
		writeErr(`${text}\n\nNode.js ${plat.version}\n`);
	}

	const env: Record<string, string> = { ...init.env };
	Object.assign(proc, {
		title: "node", version: plat.version, versions: plat.versions, arch: "arm64", platform: "linux",
		release: { name: "node" }, argv: [] as string[], execArgv: [] as string[], execPath: "/run/kw/bin/node", argv0: "node",
		env, pid: init.pid, ppid: 1, exitCode: undefined, config: { variables: {} }, features: {},
		stdin: stdinStream, stdout, stderr,
		cwd: () => cwd,
		chdir(d: string) {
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
			finish(code ?? proc.exitCode ?? 0);
			real.exit(code ?? proc.exitCode ?? 0);
		},
		reallyExit(code: number) { real.exit(code); },
		abort() { finish(134); real.exit(134); },
		kill: (pid: number, sig?: number | string) => guest.kill(pid, sig),
		umask: () => 0o022,
		getuid: () => init.uid, geteuid: () => init.uid, getgid: () => init.gid, getegid: () => init.gid, getgroups: () => [init.gid],
		nextTick: real.nextTick.bind(real),
		hrtime: real.hrtime, uptime: real.uptime.bind(real), memoryUsage: real.memoryUsage.bind(real), cpuUsage: real.cpuUsage.bind(real),
		resourceUsage: real.resourceUsage.bind(real),
		emitWarning(w: unknown, type?: unknown) {
			const name = typeof type === "string" ? type : (w as Error)?.name ?? "Warning";
			if (name === "DeprecationWarning" && proc.noDeprecation) return;
			writeErr(`(node:${init.pid}) ${name}: ${typeof w === "string" ? w : (w as Error).message}\n`);
		},
		binding() { throw new Error("process.binding is not supported"); },
		getBuiltinModule: (n: string) => { try { return loader.builtin(n.replace(/^node:/, "")); } catch { return undefined; } },
	});
	proc[Symbol.toStringTag] = "process";
	proc.hrtime.bigint = real.hrtime.bigint;
	// The platform's path and url ask its process for the directory a relative path starts from: the program's, not the host's.
	real.cwd = () => proc.cwd();

	const onUncaught = (e: unknown) => {
		if (proc.listenerCount("uncaughtException")) proc.emit("uncaughtException", e, "uncaughtException");
		else {
			printError(e);
			finish(1);
			real.exit(1);
		}
	};
	const onUnhandled = (reason: unknown, p: Promise<unknown>) => {
		if (proc.listenerCount("unhandledRejection")) proc.emit("unhandledRejection", reason, p);
		else if (!proc.listenerCount("uncaughtException")) {
			const r = reason instanceof Error ? reason : new Error(`This error originated either by throwing inside of an async function without a catch block, or by rejecting a promise which was not handled with .catch(). The promise rejected with the reason "${plat.require("util").inspect(reason)}".`);
			printError(r);
			finish(1);
			real.exit(1);
		} else proc.emit("uncaughtException", reason, "unhandledRejection");
	};
	if (!init.worker) {
		real.on("uncaughtException", onUncaught);
		real.on("unhandledRejection", onUnhandled);
	} else {
		// A worker of the program lets what nobody handles go to the platform, which reports it to the parent as the Worker's 'error' event;
		// the handlers come when the program listens for them.
		const arm = (ev: string) => {
			if (ev === "uncaughtException" || ev === "unhandledRejection") {
				proc.off("newListener", arm);
				real.on("uncaughtException", onUncaught);
				real.on("unhandledRejection", onUnhandled);
			}
		};
		proc.on("newListener", arm);
	}
	// Node's internal modules (lib/_http_*) warn on the platform's process: the program's listeners hear it too.
	real.on("warning", (w) => proc.emit("warning", w));
	real.on("exit", (code) => finish(proc.exitCode ?? code));
	real.on("beforeExit", () => proc.emit("beforeExit", proc.exitCode ?? 0));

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
			for (const w of [stdout, stderr]) {
				if (!w.isTTY) continue;
				w.rows = v.getUint16(0, true);
				w.columns = v.getUint16(2, true);
				w.emit("resize");
			}
			proc.emit("SIGWINCH", "SIGWINCH");
		} else if (m.t === "fsres") answered(m);
		else if (m.t === "fsresbatch") {
			for (const a of m.answers) answered(a);
		} else if (m.t === "stdin") {
			stdinWaiting = false;
			if (stdinRef) hold(-1);
			if (m.data) stdinStream.push(Buf.from(m.data.buffer, m.data.byteOffset, m.data.length));
			else stdinStream.push(null);
		}
	});

	if (init.worker?.stdin) {
		const sp = init.worker.stdio;
		sp.onmessage = (ev: MessageEvent) => {
			const m = ev.data;
			if (m.t !== "stdin") return;
			if (m.data) stdinStream.push(Buf.from(m.data.buffer, m.data.byteOffset, m.data.length));
			else {
				stdinStream.push(null);
				(sp as any).unref?.();
			}
		};
		(sp as any).unref?.();
	}

	// Nothing is waited for yet: the port (which a listener refs) only keeps the worker alive while hold() says so.
	port.ref(false);

	// -- fs ------------------------------------------------------------------------
	// Node's own lib/fs where the platform can run it; the one written here elsewhere, or with
	// NODECOMPAT_FS=own in the environment (to compare the two).
	const fsLib = plat.fsLib ?? plat.nodeLib;
	const { fs, promises } = fsLib && env.NODECOMPAT_FS !== "own"
		? createNodeFs(fsLib, { bridge, cwd: () => cwd, Buffer: Buf, process: proc, nextTick: real.nextTick.bind(real), watch: (p, event) => guest.watch(p, event) })
		: createFs({ bridge, cwd: () => cwd, path: path.posix, Buffer: Buf, Readable, Writable });

	// -- processes and the network (guestnet.ts) -----------------------------------
	const guest = createGuestNet({
		port, bridge, available: !!init.svc, hold, plat, process: proc, cwd: () => cwd, fs,
		readFile: (f) => { try { return fs.readFileSync(f, "utf8") as string; } catch { return undefined; } },
		unlink: (f) => { try { fs.unlinkSync(f); } catch { /* gone already */ } },
		writeFile: (f, data) => { fs.writeFileSync(f, data); },
	});

	// -- console ----------------------------------------------------------------
	const { Console } = plat.require("console") as typeof import("node:console");
	const con = new Console({ stdout, stderr, ignoreErrors: true });
	(globalThis as any).console = con;
	(globalThis as any).process = proc;
	(globalThis as any).global = globalThis;
	// fetch on the guest's network (guestnet.ts), not the host's
	{
		const hostFetch = globalThis.fetch;
		let guestFetch: typeof fetch | undefined;
		if (hostFetch) globalThis.fetch = ((...a: Parameters<typeof fetch>) => (guestFetch ??= guest.fetch(hostFetch))(...a)) as typeof fetch;
	}

	// -- modules ---------------------------------------------------------------------
	const loader = createLoader();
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
			readText: (f) => fs.readFileSync(f, "utf8") as string,
			// In one request; Node's realpathSync looks at each component.
			realpath: (p) => fs.realpathSync.native(p) as string,
			// A worker thread of the program's has no way to ask for several (workers-host.ts).
			look: init.worker ? undefined : (wants) => {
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
		});
		const resolveFile = (request: string, fromDir: string, fromFile: string): string => resolver.resolve(request, fromDir, fromFile, "require");

		const cache = new Map<string, any>();
		class Module {
			id: string; filename: string; path: string; exports: any = {}; loaded = false; children: Module[] = []; paths: string[] = []; parent: Module | null;
			constructor(id: string, parent: Module | null) {
				this.id = id;
				this.filename = id;
				this.path = path.posix.dirname(id);
				this.parent = parent;
			}
			require(id: string) { return makeRequire(this)(id); }
		}
		const wrapperParams = ["exports", "require", "module", "__filename", "__dirname"];
		const compile = (code: string, filename: string): Function =>
			plat.compile ? plat.compile(code, wrapperParams, filename)
				: new Function(...wrapperParams, `${code}\n//# sourceURL=file://${encodeURI(filename)}`);

		// Our own versions of a module get the names they lack from the platform's, so that a named import
		// of one links (an ES module fails as a whole on a missing name); calling a missing function refuses.
		const completed = new Set<unknown>();
		function builtin(name: string): any {
			const m = ownBuiltin(name);
			if (!m || completed.has(m) || !/^(fs|fs\/promises|net|tls|dns|dns\/promises|http|https)$/.test(name)) return m;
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
			if (name === "os") return osModule();
			if (name === "tty") return ttyModule();
			if (name === "module") return ModuleApi;
			if (name === "worker_threads" && plat.workerEntry) return workerThreads ??= createWorkerThreads({ plat, init, proc, cwd: () => cwd, path: path.posix, port, Readable, Writable, Buffer: Buf });
			if (name === "worker_threads" && plat.noWorkers) return workerThreads ??= plat.noWorkers();
			if (PASSTHROUGH.has(name)) return plat.require(name);
			if ((GUEST_MODULES as readonly string[]).includes(name)) return guest.builtin(name) ?? refuse(name);
			if (REFUSED.has(name)) return refusedModule(name);
			return undefined;
		}
		// A module that would reach the host: it loads (packages require such modules without using them, as npm does
		// http2), with the platform's data (constants) and every function refusing when called.
		const refusedCache = new Map<string, any>();
		function refusedModule(name: string): any {
			let m = refusedCache.get(name);
			if (m) return m;
			const fail = () => { throw Object.assign(new Error(`Node's '${name}' module is not supported by nodecompat yet (it would reach the host, not the guest)`), { code: "ERR_UNSUPPORTED_BUILTIN" }); };
			m = {};
			let real: any = {};
			try {
				real = plat.require(name);
			} catch { /* not on this platform: an empty module */ }
			for (const k of Object.keys(real)) m[k] = typeof real[k] === "function" ? Object.defineProperty(function (this: unknown) { return fail(); }, "name", { value: k }) : real[k];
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
				userInfo: () => ({ uid: init.uid, gid: init.gid, username: env.USER ?? env.LOGNAME ?? (init.uid === 0 ? "root" : "user"), homedir: home, shell: env.SHELL ?? "/bin/sh" }),
			};
		})();
		const ttyModule = () => ttyCache ??= { ...plat.require("tty"), isatty: (fd: number) => !!([init.isTTY.stdin, init.isTTY.stdout, init.isTTY.stderr] as boolean[])[fd] };
		const builtinNames = [...PASSTHROUGH, "fs", "fs/promises", "process", "os", "tty", "module", ...GUEST_MODULES, ...REFUSED].filter((n) => !n.startsWith("_"));
		// What `new Module()` gives, as npm's init does to run a file of questions.
		const CjsModule = Module;
		const ModuleApi: any = Object.assign(function Module(id = "", parent: any = null) { return new CjsModule(id, parent); }, {
			_resolveFilename: (request: string, parent?: { filename: string }) => makeRequire(parent as any ?? new CjsModule(path.posix.join(cwd, "noop.js"), null)).resolve(request),
			builtinModules: builtinNames,
			isBuiltin: (n: string) => builtinNames.includes(n.replace(/^node:/, "")),
			createRequire: (f: string | URL) => {
				let file = typeof f === "string" ? (f.startsWith("file:") ? decodeURIComponent(new URL(f).pathname) : f) : decodeURIComponent(f.pathname);
				if (file.endsWith("/")) file += "noop.js";
				return makeRequire(new Module(file, null));
			},
			_cache: cache, Module,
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
			const hit = cache.get(filename);
			if (hit) {
				resolver.ahead(false);
				return hit;
			}
			const m = new Module(filename, parent);
			if (isMain) {
				m.id = ".";
				mainModule = m;
			}
			cache.set(filename, m);
			parent?.children.push(m);
			try {
				if (filename.endsWith(".json")) {
					const text = sourceOf(filename).replace(/^﻿/, "");
					resolver.ahead(false);
					try {
						m.exports = JSON.parse(text);
					} catch (e) {
						(e as Error).message = `${filename}: ${(e as Error).message}`;
						throw e;
					}
				} else if (filename.endsWith(".node")) {
					throw Object.assign(new Error(`Native addons cannot run on the host's engine: ${filename}`), { code: "ERR_DLOPEN_FAILED" });
				} else {
					let src = sourceOf(filename);
					if (src.charCodeAt(0) === 0xfeff) src = src.slice(1);
					const isEsm = esm ? esm.formatOf(filename, () => src) === "module" : filename.endsWith(".mjs") || (!filename.endsWith(".cjs") && nearestType(filename) === "module");
					resolver.ahead(false);
					if (isEsm) {
						if (!plat.requireEsm) throw Object.assign(new Error(`ES modules are not supported on this platform: ${filename}`), { code: "ERR_REQUIRE_ESM" });
						m.exports = plat.requireEsm(filename);
					} else {
						if (src.startsWith("#!")) src = "//" + src;
						const fn = compile(src, filename);
						fn.call(m.exports, m.exports, makeRequire(m), m, filename, m.path);
					}
				}
			} catch (e) {
				resolver.ahead(false);
				cache.delete(filename);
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
				const b = builtin(bare);
				if (b !== undefined) return b;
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
			req.cache = Object.create(null);
			req.main = mainModule;
			req.extensions = Object.create(null);
			return req;
		}
		let mainModule: Module | undefined;
		// ES modules: the platform's engine asks esm.ts's hooks, which answer from the guest; wrappers of CommonJS files and of builtins call back into this loader.
		// A platform with its own ESM engine also looks at files in batches and keeps what it made of them.
		const files = plat.useModuleFiles && createModuleFiles({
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
			path: path.posix, resolver, cwd: () => cwd,
			readSource: (f) => files?.take(f) ?? (fs.readFileSync(f, "utf8") as string),
			isNativeBuiltin: (n) => n !== "console" && PASSTHROUGH.has(n),
			builtin,
			checkCjs: (src, f) => void compile(src.startsWith("#!") ? "//" + src : src, f),
		}) : undefined;
		if (esm) {
			Object.defineProperty(globalThis, CJS_KEY, { value: (f: string) => load(f, null).exports });
			Object.defineProperty(globalThis, BUILTIN_KEY, { value: (n: string) => builtin(n) });
			plat.registerHooks!(esm.hooks);
			if (files) plat.useModuleFiles!(files);
		}
		return {
			builtin,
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
					plat.importEsm(fileUrl(abs)).catch((e) => {
						if (init.worker) throw e; // an unhandled rejection: the platform tells the parent
						printError(e);
						finish(1);
						real.exit(1);
					});
				} else load(abs, null, true);
			},
			evalString(code: string, print: boolean) {
				const m = new Module(path.posix.join(cwd, "[eval]"), null);
				m.paths = [];
				const req = makeRequire(m);
				const g = globalThis as any;
				g.require = req;
				g.module = m;
				g.exports = m.exports;
				g.__filename = "[eval]";
				g.__dirname = ".";
				const r = plat.runScript ? plat.runScript(code, "[eval]") : (0, eval)(code);
				if (print) con.log(r);
			},
		};
	}

	// -- go ----------------------------------------------------------------------------
	let args = [...init.argv];
	const execArgv: string[] = [];
	let evalCode: string | undefined, print = false;
	while (args.length && args[0]!.startsWith("-") && args[0] !== "-") {
		const a = args.shift()!;
		if (a === "-v" || a === "--version") {
			stdout.write(`${plat.version}\n`);
			return void finish(0);
		} else if (a === "-e" || a === "--eval" || a === "-p" || a === "--print" || a === "-pe") {
			print = a.startsWith("-p");
			evalCode = args.shift() ?? "";
			execArgv.push(a, evalCode);
			break;
		} else if (a === "--") break;
		else execArgv.push(a);
	}
	proc.execArgv = execArgv;
	if (env.NODE_UNKERNEL_IPC) {
		const ipc = env.NODE_UNKERNEL_IPC;
		delete env.NODE_UNKERNEL_IPC;
		guest.ipcChild(ipc);
	}
	const guarded = (fn: () => void): void => {
		try {
			fn();
		} catch (e) {
			if (init.worker) throw e; // the platform tells the parent
			if (typeof (e as any)?.code === "string" && (e as any).code === "MODULE_NOT_FOUND" && args.length) {
				writeErr(`node:internal/modules/cjs/loader\n  throw err;\n  ^\n\nError: ${(e as Error).message}\n    code: 'MODULE_NOT_FOUND'\n\nNode.js ${plat.version}\n`);
			} else printError(e);
			finish(1);
			real.exit(1);
		}
	};
	// `node -`, or `node` with a stdin that is not a terminal: the script is stdin's, run like -e.
	if (evalCode === undefined && (args[0] === "-" || (!args.length && !init.isTTY.stdin))) {
		proc.argv = ["/run/kw/bin/node", ...(args[0] === "-" ? args : [])];
		const chunks: Uint8Array[] = [];
		stdinStream.on("data", (c: Uint8Array) => chunks.push(c));
		stdinStream.once("end", () => guarded(() => loader.evalString(Buf.concat(chunks).toString("utf8"), false)));
		return;
	}
	guarded(() => {
		if (evalCode !== undefined) {
			proc.argv = ["/run/kw/bin/node", ...(init.worker?.eval ? ["[worker eval]"] : []), ...args];
			loader.evalString(evalCode, print);
		} else if (args.length) {
			const script = path.posix.resolve(cwd, args[0]!);
			proc.argv = ["/run/kw/bin/node", script, ...args.slice(1)];
			loader.runMain(script);
		} else {
			writeErr("node: no script given (the interactive REPL is not supported by nodecompat yet)\n");
			finish(9);
		}
	});
}
