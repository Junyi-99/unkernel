// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Threads of a browser, for worker_threads (../workers.ts). Two halves:
//
// createThreads(): what internalBinding("worker").Worker is in Node, for
// lib/internal/worker.js in the thread that makes one. The page starts it
// (index.ts): a worker that is waiting there is taken, and it goes on when
// the one that asked blocks. All that lib/ sends goes over a port between the
// two (messaging.ts); the page tells only that a thread is over.
//
// runThread(): what lib/internal/main/worker_thread.js does in the new one,
// up to the program's script, which is the runtime's.

import { AsyncWrap } from "./asyncwrap.ts";
import { OPTIONS, type Lib } from "./lib.ts";
import type { Loop } from "./loop.ts";
import type { WorkerBoot } from "../workers.ts";

const { MessageChannel: HostChannel } = globalThis;

/** To the page (index.ts): start this thread, stop it; and to it, by the page. */
export interface NewThread { t: "wk-new"; id: number; start: ThreadStart }
export interface StopThread { t: "wk-stop"; id: number }
/** From the page: the thread is over. `error`: it did not start. */
export interface ThreadExit { t: "wk-exit"; id: number; code: number; error?: string }
/** The first message of a thread, where a program's has its InitMessage. */
export interface ThreadStart { t: "thread"; port: MessagePort; ring: SharedArrayBuffer; env: Record<string, string>; name: string; threadId: number; gc: boolean; origin: number }

export interface ThreadsDeps {
	lib: Lib;
	loop: Loop;
	post(m: unknown, transfer: Transferable[]): void;
	/** The program's environment. */
	env(): Record<string, string>;
	/** When the process started (startClock()). */
	origin(): number;
}

export function createThreads(d: ThreadsDeps) {
	const { lib, loop } = d;
	const running = new Map<number, { onexit?: (code: number, error?: string, reason?: string) => void; ended(code: number, error?: string): void }>();
	let last = 0;

	/** As disarm.ts's: what lib/internal/worker.js calls the handle. */
	function startThread(env: Record<string, string> | undefined, limits: Float64Array, _track: boolean, name: string): any {
		const id = ++last, { port1, port2 } = new HostChannel(), ring = lib.messaging!.newRing();
		let state: "new" | "running" | "over" = "new", refed = true, threadId = -1;
		const messagePort = lib.messaging!.fromHost(port1, ring, 0);
		const handle: any = {
			get threadId() { return threadId; },
			set threadId(n: number) {
				threadId = n;
				lib.messaging!.hold(ring, 1, n);
			},
			threadName: name, messagePort,
			// Those of V8's heap in a browser, which cannot be set.
			getResourceLimits: () => limits.map((mb, i) => (mb > 0 ? mb : [48, 4096, 0, 4][i]!)),
			startThread() {
				state = "running";
				if (refed) loop.hold(1);
				running.set(id, {
					ended(code, error) {
						state = "over";
						// What it posted before may still be on its way here.
						loop.later(() => {
							running.delete(id);
							messagePort.close();
							if (refed) loop.hold(-1);
							wrap.call(() => handle.onexit?.(code, error && "ERR_WORKER_INIT_FAILED", error));
							wrap.destroy();
						}, true, 4);
					},
				});
				// (SHARE_ENV: a copy, for there are no objects that two threads see.)
				const vars = env ?? { ...d.env() };
				const start: ThreadStart = { t: "thread", port: port2, ring, env: vars, name, threadId: handle.threadId, gc: "gc" in globalThis, origin: d.origin() };
				d.post({ t: "wk-new", id, start } satisfies NewThread, [port2]);
			},
			stopThread() {
				if (state === "running") d.post({ t: "wk-stop", id } satisfies StopThread, []);
			},
			ref() {
				if (!refed && state === "running") loop.hold(1);
				refed = true;
			},
			unref() {
				if (refed && state === "running") loop.hold(-1);
				refed = false;
			},
			hasRef: () => refed && state === "running",
			loopStartTime: () => -1, loopIdleTime: () => 0,
			// What only V8's own tools give.
			takeHeapSnapshot() {}, getHeapStatistics() {}, cpuUsage() {}, startCpuProfile() {}, stopCpuProfile() {}, startHeapProfile() {}, stopHeapProfile() {},
		};
		const wrap = new AsyncWrap(lib.require, handle, "WORKER");
		handle.getAsyncId = () => wrap.id;
		return handle;
	}

	/** Those that Node does not know, or not for a thread alone. */
	const refused = (args: string[], alone: boolean): string[] | undefined => {
		const { options, aliases, processOnly } = lib.require(OPTIONS) as { options: [string, { type: number }][]; aliases: [string, unknown][]; processOnly: string[] };
		const known = new Set([...options, ...aliases].map(([name]) => name.split(/[ =]/, 1)[0]!)), valued = new Set(options.filter(([, { type }]) => type > 2).map(([name]) => name)), own = new Set(alone ? processOnly : []);
		const bad = args.filter((a, i) => {
			const name = a.split("=", 1)[0]!.replace(/^--no-/, "--");
			return /^-./.test(a) && (own.has(name) || !known.has(name) || (valued.has(name) && !a.includes("=") && i + 1 === args.length));
		});
		return bad.length ? bad : undefined;
	};
	return {
		startThread,
		invalidOptions: (execArgv: string[] | undefined, nodeOptions: string | undefined) => ({
			invalidExecArgv: execArgv && refused(execArgv.map(String), true), invalidNodeOptions: nodeOptions ? refused(nodeOptions.split(/\s+/), false) : undefined,
		}),
		/** The channel to the page for the guest's files and processes: the browser's own ports. */
		channel: () => new HostChannel(),
		exited: (m: ThreadExit) => running.get(m.id)?.ended(m.code, m.error),
	};
}

export interface ThreadDeps {
	lib: Lib;
	real: any;
	start: ThreadStart;
	/** Where the thread ends; does not return. */
	leave(code: number): never;
	/** The runtime, on what the parent sent. */
	run(boot: WorkerBoot): void;
}

/** In a new thread: its process, the messages of its parent, and then the program. */
export function runThread({ lib, real, start, leave, run }: ThreadDeps): void {
	const { internalBinding } = lib;
	const worker = internalBinding("worker");
	Object.assign(worker, { isMainThread: false, ownsProcessState: false, threadId: start.threadId, threadName: start.name });
	const { createWorkerStdio, messageTypes, kStdioWantsMoreDataCallback } = lib.require("internal/worker/io");
	const port = lib.messaging!.fromHost(start.port, start.ring, 1);
	worker.envPort = port;

	let stdio: any;
	for (const name of ["stdin", "stdout", "stderr"])
		Object.defineProperty(real, name, { configurable: true, enumerable: true, get: () => (stdio ??= createWorkerStdio())[name] });
	real._exiting = false;
	real.reallyExit = (code?: number) => leave(code ?? real.exitCode ?? 0);
	real.exit = (code?: number) => {
		if (code !== undefined) real.exitCode = code;
		if (!real._exiting) {
			real._exiting = true;
			real.emit("exit", real.exitCode ?? 0);
		}
		return leave(Number(real.exitCode ?? 0));
	};
	const { onGlobalUncaughtException: uncaught, hasUncaughtExceptionCaptureCallback, setUncaughtExceptionCaptureCallback } = lib.require("internal/process/execution");
	Object.assign(real, { hasUncaughtExceptionCaptureCallback, setUncaughtExceptionCaptureCallback });
	real._fatalException = (error: unknown, fromPromise: boolean): boolean => {
		let threw = false;
		try {
			if (uncaught(error, fromPromise)) return true;
		} catch (e) {
			error = e;
			threw = true;
		}
		if (!real._exiting) {
			real._exiting = true;
			real.exitCode = 1;
			if (!threw) try {
				real.emit("exit", 1);
			} catch { /* it ends all the same */ }
		}
		let serialized;
		try {
			serialized = lib.require("internal/error_serdes").serializeError(error);
		} catch { /* told below */ }
		port.postMessage(serialized ? { type: messageTypes.ERROR_MESSAGE, error: serialized } : { type: messageTypes.COULD_NOT_SERIALIZE_ERROR });
		lib.require("internal/async_hooks").clearAsyncIdStack();
		return leave(Number(real.exitCode ?? 1));
	};

	port.on("message", (m: any) => {
		if (m.type === messageTypes.LOAD_SCRIPT) {
			port.unref();
			const threads = lib.require("worker_threads");
			threads.parentPort = m.publicPort;
			threads.workerData = m.workerData;
			lib.require("internal/worker/io").sharedCwdCounter = m.cwdCounter;
			if (!m.hasStdin) real.stdin.push(null);
			port.postMessage({ type: messageTypes.UP_AND_RUNNING });
			run(m.workerData.__nodecompat);
		} else if (m.type === messageTypes.STDIO_PAYLOAD) for (const { chunk, encoding } of m.chunks) real[m.stream].push(chunk, encoding);
		else real[m.stream][kStdioWantsMoreDataCallback]();
	});
	port.start();
}
