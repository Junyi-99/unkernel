// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// worker_threads for the guest's program: Node's own (lib/worker_threads.js
// and internal/worker, compiled by modules/threads.ts) on the binding made
// here over the platform's. A `new Worker()` starts another worker of the
// platform, which runs the same runtime (runtime.ts) as the one that runs the
// program: its own `process`, its own module cache, its own requests to the
// guest through a channel of its own (workers-host.ts), not through the worker
// that created it. All between the two threads is Node's: the message ports,
// the streams (worker.stdout is what the child's process.stdout sends, piped
// into the parent's), errors, exit, heap snapshots.
//
//   lib/internal/worker.js: Worker            (here, on the guest)
//     -> WorkerImpl: the platform's, started with the runtime's entry; the
//        message that names the script (LOAD_SCRIPT) is changed on its way
//     -> the platform's lib/internal/main/worker_thread.js loads
//        worker-node.ts, by the --require that all threads have (disarm.ts)
//     -> that finds `workerData.__nodecompat`, runtime.ts the rest

import type { InitMessage, Platform, Port } from "./runtime.ts";
import type { TraceLog } from "./traceevents.ts";

/** Bytes of one answer that the blocking channel of a worker holds (as host.ts). */
const CHANNEL = 1 << 20;

/** What the child's entry gets in workerData.__nodecompat. */
export interface WorkerBoot {
	init: InitMessage;
	hostPort: MessagePort;
}
/** InitMessage.worker: what makes a runtime a nested worker's. */
export interface WorkerInit {
	threadId: number;
	/** What init.argv[0] is: false, a file; "classic", code; "data-url", a URL; "internal", a module of lib/ (InternalWorker). */
	doEval: false | "classic" | "data-url" | "internal";
	/** Node's options for it: its own, or its parent's. */
	execArgv: string[];
	/** Has one message, a WorkerData: for the runtime to take once it can make of it what the program sent (a FileHandle). */
	data: MessagePort;
	/** Counts the main thread's chdir(), and its value when init.cwd was looked up. */
	cwdCounter: Uint32Array;
	cwdSeen: number;
	trackUnmanagedFds: boolean;
	/** Those the program asked for; -1: V8's choice. */
	resourceLimits: Float64Array;
	/** The program traces (traceevents.ts). */
	trace?: TraceLog;
}

/** Of the message of lib/internal/worker.js. */
export interface WorkerData {
	workerData: unknown;
	environmentData: Map<unknown, unknown>;
	mainThreadPort: MessagePort;
}

export interface WorkersEnv {
	plat: Platform;
	init: InitMessage;
	/** The program's `process`: env and cwd are what a new worker inherits. */
	proc: any;
	cwd(): string;
	/** The runtime's port to the host: a new worker's channel is handed to the host through it. */
	port: Port;
	/** Throws where the program may not start workers (permission.ts). */
	allowed(): void;
	/** What the worker is to trace. */
	trace(): TraceLog | undefined;
}

/**
 * Variables the platform's own start of a worker would act on, with the host's files (NODE_OPTIONS' --require,
 * NODE_V8_COVERAGE): the platform's worker starts without them, and the runtime puts them back.
 */
const NODES_OWN = /^NODE_/;

/**
 * The limits for the platform's worker. Some that V8 cannot start with end the whole process, and with it the host:
 * a heap too small for its own snapshot, a stack too small for Node's start, more address space for code than there is.
 * (A heap of 4 MiB is still too small to run in: the worker ends with ERR_WORKER_OUT_OF_MEMORY.)
 *
 * What no limit here prevents: near the end of its heap a thread gets 16 MiB more before it is stopped, and V8 aborts the
 * whole process, the host's, when one allocation needs more than that (an array that grows, a big JSON.parse()).
 */
function platformLimits(asked: Float64Array, native: any): Float64Array {
	const limits = asked.slice();
	const set = (i: number, to: (mb: number) => number) => {
		if (limits[i]! > 0) limits[i] = to(limits[i]!);
	};
	set(native.kMaxOldGenerationSizeMb, (mb) => Math.max(mb, 4));
	set(native.kStackSizeMb, (mb) => Math.max(mb, 0.3));
	set(native.kCodeRangeSizeMb, (mb) => Math.min(mb, 128));
	return limits;
}

/** internalBinding("worker") for the program. `native` is the platform's. */
export function createWorkerBinding(e: WorkersEnv, native: any): any {
	const { plat, init } = e;
	const { startThread, invalidOptions } = plat.threads!;
	const { MessageChannel } = plat.require("worker_threads");

	/** The platform's object for a thread, as lib/internal/worker.js drives it. */
	const WorkerImpl = function (_url: unknown, env: Record<string, string> | null | undefined, execArgv: string[] | undefined, limits: Float64Array, trackUnmanagedFds: boolean, internal: boolean, name: string): any {
		if (!internal) e.allowed();
		// Node itself says which options it does not take, from an object that is never started.
		if (execArgv || env?.NODE_OPTIONS) {
			const invalid = invalidOptions(execArgv, env?.NODE_OPTIONS, limits);
			if (invalid.invalidExecArgv || invalid.invalidNodeOptions) return invalid;
		}
		// undefined: the environment is the parent's own (SHARE_ENV); null: a copy of it.
		const own: Record<string, string> = {}, vars: Record<string, string> = {};
		const from = env ?? e.proc.env;
		for (const k of Object.keys(from)) {
			const mine = NODES_OWN.test(k);
			(mine ? own : vars)[k] = from[k]!;
			if (mine && env === undefined) delete from[k];
		}
		const asked = limits.slice();
		const handle = startThread(env === undefined ? undefined : vars, platformLimits(limits, native), true, name);
		// What the program asked for, and V8's own choice of the rest.
		const { getResourceLimits } = handle;
		handle.getResourceLimits = () => getResourceLimits.call(handle).map((mb: number, i: number) => (asked[i]! > 0 ? asked[i] : mb));
		const threadId: number = (handle.threadId = Atomics.add(new Int32Array(init.ids!), 1, 1) + 1);
		const port = handle.messagePort;
		const post = port.postMessage;
		port.postMessage = (m: any, transfer: any[] = []) => {
			if (m.type !== "loadScript") return post.call(port, m, transfer);
			const hostCh: MessageChannel = plat.threads!.channel?.() ?? new MessageChannel(), dataCh = new MessageChannel(), unused = new MessageChannel();
			const sab = new SharedArrayBuffer(16 + CHANNEL);
			const cwdSeen = Atomics.load(m.cwdCounter as Uint32Array, 0);
			const boot: WorkerBoot = {
				init: {
					t: "init", argv: [m.filename, ...m.argv ?? []], env: own, cwd: e.cwd(), pid: init.pid, uid: init.uid, gid: init.gid,
					isTTY: { stdin: false, stdout: false, stderr: false }, rows: init.rows, cols: init.cols, sab, svc: init.svc, ids: init.ids, scope: init.scope, inspect: init.inspect,
					worker: {
						threadId, doEval: m.doEval, execArgv: (execArgv ?? e.proc.execArgv).map(String), data: dataCh.port1, cwdCounter: m.cwdCounter, cwdSeen, trackUnmanagedFds, resourceLimits: asked, trace: e.trace(),
					},
				},
				hostPort: hostCh.port1,
			};
			try {
				const { workerData, environmentData, mainThreadPort } = m;
				dataCh.port2.postMessage({ workerData, environmentData, mainThreadPort } satisfies WorkerData, transfer.filter((x) => x !== m.publicPort));
			} catch (err) {
				for (const ch of [hostCh, dataCh, unused]) ch.port1.close();
				throw err;
			}
			post.call(port, {
				// (The runtime is there by --require, whatever this says.)
				...m, argv: undefined, filename: "", doEval: "classic", environmentData: undefined, mainThreadPort: unused.port1,
				workerData: { __nodecompat: boot },
			}, [hostCh.port1, dataCh.port1, unused.port1, m.publicPort]);
			// The host serves this worker's requests on the other end.
			e.port.post({ t: "wk-open", thread: threadId, port: hostCh.port2, sab, limits: limits[native.kMaxOldGenerationSizeMb]! > 0 }, [hostCh.port2]);
		};
		return handle;
	};

	const me = init.worker;
	return { ...native, Worker: WorkerImpl, isMainThread: !me, ownsProcessState: !me, isInternalThread: me?.doEval === "internal", threadId: me?.threadId ?? 0, threadName: me ? native.threadName : "",
		resourceLimits: me ? native.resourceLimits.map((mb: number, i: number) => (me.resourceLimits[i]! > 0 ? me.resourceLimits[i]! : mb)) : native.resourceLimits };
}

/**
 * What a thread that is not the main one has other than its parent (lib/internal/bootstrap/switches). Errors nobody
 * catches, rejections and the end are the platform's to deal with, which tells the parent: it does so with its own
 * process, whose events are the program's here. `on.exit`: process.exit() is called, `on.ended`: the thread ends.
 */
export function workerProcess(proc: any, real: any, lib: { require(id: string): unknown }, on: { exit(code?: unknown): void; ended(): void }): void {
	const { unavailable } = lib.require("internal/process/worker_thread_only") as any;
	for (const name of ["abort", "chdir", "execve", "initgroups", "setgroups", "setegid", "seteuid", "setgid", "setuid"]) proc[name] = unavailable(`process.${name}()`);
	const { umask } = proc;
	proc.umask = (mask?: unknown) => {
		if (mask !== undefined) unavailable("Setting process.umask()")();
		return umask();
	};
	if (proc.env.NODE_CHANNEL_FD) {
		for (const name of ["channel", "connected"]) Object.defineProperty(proc, name, { configurable: true, get: unavailable(`process.${name}`) });
		for (const name of ["send", "disconnect"]) proc[name] = unavailable(`process.${name}()`);
	}
	for (const name of ["exitCode", "_exiting", "_fatalException"]) {
		Object.defineProperty(proc, name, { configurable: true, enumerable: name === "exitCode", get: () => real[name], set: (v) => (real[name] = v) });
	}
	proc.exit = (...code: unknown[]) => {
		on.exit(code[0]);
		return real.exit(...code);
	};
	for (const name of ["setUncaughtExceptionCaptureCallback", "hasUncaughtExceptionCaptureCallback"]) proc[name] = real[name].bind(real);
	const { emit } = real;
	real.emit = (...a: unknown[]): boolean => {
		const heard = Reflect.apply(emit, real, a);
		try {
			return Boolean(Reflect.apply(proc.emit, proc, a) || heard);
		} finally {
			if (a[0] === "exit") on.ended();
		}
	};
}

/** The descriptors a thread opens and closes, as C++ watches them (Environment::AddUnmanagedFd): workers-host.ts closes what it leaves open. */
export function trackFds(fs: any, w: WorkerInit, proc: any, port: Port): void {
	const { open, close } = fs;
	const mine = new Set<number>();
	const opened = (fd: number): number => {
		if (!w.trackUnmanagedFds) port.post({ t: "wk-fd", fd, mine: false });
		else if (mine.has(fd)) proc.emitWarning(`File descriptor ${fd} opened in unmanaged mode twice`);
		mine.add(fd);
		return fd;
	};
	fs.open = (...a: any[]) => {
		const req = a[3];
		if (req?.oncomplete) {
			const { oncomplete } = req;
			req.oncomplete = function (err: unknown, fd: number) {
				if (!err) opened(fd);
				oncomplete.call(this, err, fd);
			};
		}
		const r = open(...a);
		return typeof r === "number" ? opened(r) : r;
	};
	fs.close = (...a: any[]) => {
		if (!mine.delete(a[0]) && w.trackUnmanagedFds) proc.emitWarning(`File descriptor ${a[0]} closed but not opened in unmanaged mode`);
		return close(...a);
	};
}

/** FileHandles in messages. What is under them (fsbinding.ts) is no object the platform can send, as Node's C++ one is: its descriptor goes. */
export function sendFileHandles(lib: { require(id: string): unknown; internalBinding(name: string): unknown }, nodeFs: { binding: any; internal(id: string): any }, internal: (id: string) => any, port: Port): void {
	const { kTransfer, kTransferList, kDeserialize } = lib.require("internal/worker/js_transferable") as any;
	const { FileHandle } = nodeFs.internal("internal/fs/promises");
	const { [kTransfer]: transfer, [kDeserialize]: deserialize } = FileHandle.prototype;
	Object.assign(FileHandle.prototype, {
		[kTransferList]: () => [],
		[kTransfer]() {
			const { data, ...rest } = transfer.call(this);
			const fd: number = data.handle.releaseFD();
			port.post({ t: "wk-fd", fd, mine: false });
			return { ...rest, data: { fd } };
		},
		[kDeserialize]({ fd }: { fd: number }) {
			port.post({ t: "wk-fd", fd, mine: true });
			deserialize.call(this, { handle: new nodeFs.binding.FileHandle(fd) });
		},
	});
	(lib.internalBinding("messaging") as any).setDeserializerCreateObjectFunction((info: string) => {
		// As setup() of lib/internal/worker/js_transferable.js, with the program's modules.
		const [id, name] = info.split(":") as [string, string];
		const m = id === "internal/fs/promises" ? nodeFs.internal(id) : internal(id);
		if (!m) throw new Error(`Missing internal module '${id}'`);
		if (typeof m[name] !== "function" || typeof m[name].prototype?.[kDeserialize] !== "function") throw new Error(`Unknown deserialize spec ${info}`);
		return new m[name]();
	});
}
