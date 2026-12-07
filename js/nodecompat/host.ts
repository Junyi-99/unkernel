// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The host end of nodecompat: a host command (js/core/commands.ts) that runs
// the program a guest `node` was asked to run on the host's own JS engine,
// in a worker (runtime.ts), instead of in the guest on an emulated CPU.
//
//   guest `node app.js`  --kwcmd-->  this handler  --worker-->  runtime.ts
//        ^ files: fsCall()  <------------------------------------+
//
// The worker's stdout and stderr go to the guest process's, its stdin comes
// from the guest process's, its exit code is the guest process's. File
// system calls the worker makes go back to the guest process as fsCall()
// requests, which the guest's kernel executes. A blocking call (fs.xSync)
// makes the worker wait (Atomics.wait) on a shared buffer that this fills
// in; an asynchronous one is answered by a message.

import type { HostCommand, HostCommandContext } from "../core/commands.ts";
import type { InitMessage } from "./runtime.ts";

/** The platform's way to run runtime.ts in a worker (worker-node.ts for Node). */
export interface WorkerHandle {
	post(msg: unknown, transfer?: Transferable[]): void;
	onMessage(cb: (msg: any) => void): void;
	/** The worker ended: its exit code (undefined where the platform gives none). */
	onExit(cb: (code: number | undefined) => void): void;
	onError(cb: (err: Error) => void): void;
	terminate(): void;
}

export interface NodeCommandOptions {
	spawn(): WorkerHandle;
}

/** Bytes of one answer the worker's blocking channel holds; a bigger answer takes a second buffer. */
const CHANNEL = 1 << 20;
const EIO = 5;

export function createNodeCommand(opts: NodeCommandOptions): HostCommand {
	return (ctx) => session(ctx, opts);
}

function session(ctx: HostCommandContext, opts: NodeCommandOptions): Promise<number> {
	if (!ctx.fsCall) throw new Error("the guest's kwcmd is older than protocol version 2 (no file system service): update the base image");
	const fsCall = ctx.fsCall;
	const sab = new SharedArrayBuffer(16 + CHANNEL);
	const ctl = new Int32Array(sab, 0, 4);
	const stash = new Map<number, Uint8Array>();
	const w = opts.spawn();
	const out = ctx.stdout.getWriter();
	const err = ctx.stderr.getWriter();
	const stdin = ctx.stdin.getReader();
	let code: number | undefined;

	return new Promise<number>((resolve) => {
		let done = false;
		const end = (c: number) => {
			if (done) return;
			done = true;
			w.terminate();
			out.releaseLock();
			err.releaseLock();
			stdin.cancel().catch(() => {});
			resolve(c);
		};
		const swallow = () => {};

		ctx.signal.addEventListener("abort", () => end(143));

		w.onError((e) => {
			err.write(`${e.stack ?? e.message}\n`).catch(swallow);
			end(1);
		});
		w.onExit((c) => {
			// Messages the worker posted before it ended are delivered first, but a turn later.
			setTimeout(() => end(code ?? c ?? 0), 0);
		});
		w.onMessage((m) => {
			switch (m.t) {
				case "fs": {
					fsCall(m.op, m.args).then(
						(a) => {
							if (m.sync) {
								ctl[1] = a.errno;
								ctl[2] = a.data.length;
								if (a.data.length <= CHANNEL) {
									new Uint8Array(sab, 16, a.data.length).set(a.data);
									ctl[3] = 0;
								} else {
									stash.set(m.id, a.data);
									ctl[3] = 1;
								}
								Atomics.store(ctl, 0, 1);
								Atomics.notify(ctl, 0);
							} else w.post({ t: "fsres", id: m.id, errno: a.errno, data: a.data });
						},
						(e: Error) => {
							if (m.sync) {
								ctl[1] = EIO;
								ctl[2] = 0;
								ctl[3] = 0;
								Atomics.store(ctl, 0, 1);
								Atomics.notify(ctl, 0);
							} else w.post({ t: "fsres", id: m.id, error: e.message });
						},
					);
					break;
				}
				case "fetch": {
					const data = stash.get(m.id)!;
					stash.delete(m.id);
					new Uint8Array(m.sab, 8, data.length).set(data);
					const c2 = new Int32Array(m.sab, 0, 1);
					Atomics.store(c2, 0, 1);
					Atomics.notify(c2, 0);
					break;
				}
				case "svc":
					// Process and socket service (svc.ts): the payloads are carried, not looked at.
					ctx.svc?.send(m.data).catch(swallow);
					break;
				case "out":
					(m.fd === 2 ? err : out).write(m.data).catch(swallow);
					break;
				case "stdin":
					stdin.read().then((r) => w.post({ t: "stdin", data: r.done ? null : r.value }), () => w.post({ t: "stdin", data: null }));
					break;
				case "exit":
					code = m.code;
					break;
			}
		});

		ctx.svc?.onEvent((data) => w.post({ t: "svcev", data }));
		const init: InitMessage = {
			t: "init", argv: [...ctx.args], env: { ...ctx.env }, cwd: ctx.cwd, pid: ctx.pid, uid: ctx.uid, gid: ctx.gid,
			isTTY: { ...ctx.isTTY }, rows: ctx.rows, cols: ctx.cols, sab, svc: !!ctx.svc,
		};
		w.post(init);
	});
}
