// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// worker_threads for the guest's program. A `new Worker()` starts another
// worker of the platform that runs the same runtime (runtime.ts) as the one
// that runs the program: its own `process` (env, argv, exit code), its own
// module cache, its own file system calls, which reach the guest through a
// channel of its own (workers-host.ts), not through the worker that created
// it. What the program sees of the Worker (messages, workerData, transfer,
// errors, exit events, MessageChannel, SharedArrayBuffer, BroadcastChannel)
// is the platform's own worker_threads: this builds a subclass of its Worker
// that boots the runtime instead of the program's file, and a module whose
// isMainThread, parentPort, workerData and threadId are the program's
// instead of the runtime worker's.
//
// The platform must provide a worker_threads with that API (the browser's
// polyfill later) and the URL of the entry that runs the runtime in a worker
// (worker-node.ts for Node): the entry finds `workerData.__nodecompat`.

import type { InitMessage, Platform, Port } from "./runtime.ts";

/** Bytes of one answer that the blocking channel of a worker holds (as host.ts). */
const CHANNEL = 1 << 20;

/** What the child's entry gets in workerData.__nodecompat. */
export interface WorkerBoot {
	init: InitMessage;
	hostPort: MessagePort;
}
/** InitMessage.worker: what makes a runtime a nested worker's. */
export interface WorkerInit {
	workerData: unknown;
	/** Output the parent wants as streams (worker.stdout / stderr) instead of the guest's. */
	stdout: boolean;
	stderr: boolean;
	/** worker.stdin is a stream to write to. */
	stdin: boolean;
	/** The channel to the parent for those streams. */
	stdio: MessagePort;
	/** init.argv[0] is code, not a file. */
	eval: boolean;
	/** Node's options for it: its own, or its parent's. */
	execArgv: string[];
}

export interface WorkersEnv {
	plat: Platform;
	init: InitMessage;
	/** The program's `process`: env and cwd are what a new worker inherits. */
	proc: any;
	cwd(): string;
	path: typeof import("node:path").posix;
	/** The runtime's port to the host: a new worker's channel is handed to the host through it. */
	port: Port;
	Readable: typeof import("node:stream").Readable;
	Writable: typeof import("node:stream").Writable;
	Buffer: typeof import("node:buffer").Buffer;
}

export function createWorkerThreads(e: WorkersEnv): any {
	const { plat, init, path } = e;
	const real = plat.require("worker_threads");
	const me = init.worker;
	const invalid = (name: string, expected: string, v: unknown) =>
		Object.assign(new TypeError(`The "${name}" argument must be ${expected}. Received ${v === null ? "null" : typeof v === "object" ? "an instance of " + (v as object).constructor?.name : "type " + typeof v + " (" + String(v) + ")"}`), { code: "ERR_INVALID_ARG_TYPE" });

	class Worker extends (real.Worker as typeof import("node:worker_threads").Worker) {
		constructor(filename: string | URL, options: any = {}) {
			const isEval = !!options.eval;
			let file = "";
			if (isEval) {
				if (typeof filename !== "string") throw invalid("filename", "of type string", filename);
			} else if (typeof filename === "object" && filename !== null && (filename as URL).protocol === "file:") file = decodeURIComponent((filename as URL).pathname);
			else if (typeof filename === "string") {
				if (!/^(\/|\.\.?(\/|$))/.test(filename) && !filename.startsWith("file:")) {
					throw Object.assign(new TypeError(`The worker script or module filename must be an absolute path or a relative path starting with './' or '../'. Received "${filename}"`), { code: "ERR_WORKER_PATH" });
				}
				file = filename.startsWith("file:") ? decodeURIComponent(new URL(filename).pathname) : path.resolve(e.cwd(), filename);
			} else throw invalid("filename", "of type string or an instance of URL", filename);

			const hostCh = new real.MessageChannel() as MessageChannel;
			const stdioCh = new real.MessageChannel() as MessageChannel;
			const sab = new SharedArrayBuffer(16 + CHANNEL);
			const argv: string[] = (options.argv ?? []).map(String);
			const env = options.env && typeof options.env === "object" ? { ...options.env } : { ...e.proc.env };
			const boot: WorkerBoot = {
				init: {
					t: "init", argv: [isEval ? filename as string : file, ...argv], env, cwd: e.cwd(), pid: init.pid, uid: init.uid, gid: init.gid,
					isTTY: { stdin: false, stdout: false, stderr: false }, rows: init.rows, cols: init.cols, sab,
					worker: { workerData: options.workerData, stdout: !!options.stdout, stderr: !!options.stderr, stdin: !!options.stdin, stdio: stdioCh.port1, eval: isEval, execArgv: (options.execArgv ?? e.proc.execArgv).map(String) },
				},
				hostPort: hostCh.port1,
			};
			super(plat.workerEntry as URL, {
				workerData: { __nodecompat: boot },
				transferList: [hostCh.port1, stdioCh.port1, ...(options.transferList ?? [])],
				name: options.name,
				resourceLimits: options.resourceLimits,
				// What the runtime needs (node.ts), not the program's options.
				execArgv: [...plat.process.execArgv],
			} as any);
			// The host serves this worker's file system calls on the other end.
			e.port.post({ t: "wk-open", port: hostCh.port2, sab }, [hostCh.port2 as any]);

			const out = new e.Readable({ read() {} }), err = new e.Readable({ read() {} });
			let stdin: import("node:stream").Writable | null = null;
			const sp = stdioCh.port2 as any;
			if (options.stdin) {
				stdin = new e.Writable({
					write(chunk: Uint8Array, _enc, cb) {
						const copy = new Uint8Array(chunk.length);
						copy.set(chunk);
						sp.postMessage({ t: "stdin", data: copy }, [copy.buffer]);
						cb();
					},
					final(cb) {
						sp.postMessage({ t: "stdin", data: null });
						cb();
					},
				});
			}
			let ended = false;
			const end = () => {
				if (ended) return;
				ended = true;
				out.push(null);
				err.push(null);
				sp.close();
			};
			sp.on("message", (m: any) => {
				if (m.t === "out") (m.fd === 2 ? err : out).push(e.Buffer.from(m.data.buffer, m.data.byteOffset, m.data.length));
				else if (m.t === "end") end();
			});
			sp.unref();
			// The child says "end" when it finishes; if it was killed, its streams end shortly after its exit.
			this.once("exit", () => setTimeout(end, 20).unref());
			Object.defineProperties(this, {
				stdout: { value: out, enumerable: true },
				stderr: { value: err, enumerable: true },
				stdin: { value: stdin, enumerable: true },
			});
		}
	}

	return {
		...real,
		isMainThread: !me,
		parentPort: me ? real.parentPort : null,
		workerData: me ? me.workerData : null,
		// the platform's own ids (the main thread is 0, as in the program's view): worker.threadId of the parent is the child's threadId
		threadId: me ? real.threadId : 0,
		Worker,
	};
}
