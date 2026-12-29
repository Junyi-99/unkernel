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
import { createInspector, type Inspector, type InspectTarget } from "./inspect-host.ts";
import type { EngineNeeds } from "./flags.ts";
import { AREA_OP, dropPin, encodePlace } from "./direct.ts";
import { gather } from "./protocol.ts";
import type { InitMessage } from "./runtime.ts";
import { EV, u32 } from "./svc.ts";

/** The platform's way to run runtime.ts in a worker (worker-node.ts for Node). */
export interface WorkerHandle {
	post(msg: unknown, transfer?: Transferable[]): void;
	onMessage(cb: (msg: any) => void): void;
	/** The worker ended: its exit code (undefined where the platform gives none). */
	onExit(cb: (code: number | undefined) => void): void;
	onError(cb: (err: Error) => void): void;
	terminate(): void;
	/** The V8 inspector of its threads, where the platform reaches it from here and the program may use it (node.ts, inspect-node.ts). */
	inspect?: InspectTarget;
}

export interface NodeCommandOptions {
	/** `needs`: what the program's options ask of its worker (flags.ts), as the worker says: to be checked. Any will do without. */
	spawn(needs?: EngineNeeds): WorkerHandle;
	/** Whether the engine has an option of that name. */
	isEngineOption?(name: string): Promise<boolean>;
	/**
	 * Whether this program's worker may make its synchronous file system calls in memory it shares with
	 * the guest (direct.ts): several times as fast. **The worker then has all of the guest's memory, the
	 * kernel's too, and the program can get at what its worker has**: only for users that may become root anyway.
	 */
	direct?(program: HostCommandContext): boolean;
}

/** Bytes of one answer the worker's blocking channel holds; a bigger answer takes a second buffer. */
const CHANNEL = 1 << 20;
const EIO = 5;
const ENODEV = 19;
/** The most output one request takes to the guest. */
const MAX_OUTPUT = 60000;

export function createNodeCommand(opts: NodeCommandOptions): HostCommand {
	return (ctx) => session(ctx, opts);
}

function session(ctx: HostCommandContext, opts: NodeCommandOptions): Promise<number> {
	if (!ctx.fsCall || !ctx.svc) throw new Error("the guest's kwcmd is older than protocol version 3 (no process and socket service): update the base image");
	const fsCall = ctx.fsCall;
	const sab = new SharedArrayBuffer(16 + CHANNEL);
	const ctl = new Int32Array(sab, 0, 4);
	const stash = new Map<number, Uint8Array>();
	/** The area the program's worker uses in place (direct.ts). */
	let directPin: { slot: number; token: number } | undefined;
	const mayDirect = !!ctx.shared && !!opts.direct?.(ctx);
	let w = opts.spawn();
	const out = ctx.stdout.getWriter();
	const err = ctx.stderr.getWriter();
	const stdin = ctx.stdin.getReader();
	let code: number | undefined;
	/** The program's inspector: there once it asked for one. */
	let inspector: Inspector | undefined;

	return new Promise<number>((resolve) => {
		let done = false;
		const end = (c: number) => {
			if (done) return;
			flushOutput();
			done = true;
			inspector?.release();
			w.terminate();
			// Late: the thread may still be at its last copy.
			if (directPin) setTimeout(dropPin, 500, ctx.shared!.table, directPin);
			out.releaseLock();
			err.releaseLock();
			stdin.cancel().catch(() => {});
			resolve(c);
		};
		const swallow = () => {};
		/** Answers to asynchronous requests: those that come together go to the worker together. */
		const answers = gather<unknown>((all) => {
			if (!done) w.post(all.length > 1 ? { t: "fsresbatch", answers: all } : { t: "fsres", ...(all[0] as object) });
		});
		const request = (id: number, op: number, args: Uint8Array) => {
			// A worker thread's (workers-host.ts) has an id of its own kind, and its own way back.
			const reply = (a: object) => (typeof id === "number" ? answers.add({ id, ...a }) : w.post({ t: "fsres", id, ...a }));
			fsCall(op, args).then((a) => reply({ errno: a.errno, data: a.data }), (e: Error) => reply({ error: e.message }));
		};
		/** Answer the worker's blocked call. */
		const answer = (id: number, errno: number, data: Uint8Array) => {
			ctl[1] = errno;
			ctl[2] = data.length;
			if (data.length <= CHANNEL) {
				new Uint8Array(sab, 16, data.length).set(data);
				ctl[3] = 0;
			} else {
				stash.set(id, data);
				ctl[3] = 1;
			}
			Atomics.store(ctl, 0, id); // which question it is of (runtime.ts blocking())
			Atomics.notify(ctl, 0);
		};

		ctx.signal.addEventListener("abort", () => end(143));

		const attach = (mine: WorkerHandle): void => {
			mine.onError((e) => {
				if (mine !== w) return;
				err.write(`${e.stack ?? e.message}\n`).catch(swallow);
				end(1);
			});
			mine.onExit((c) => {
				if (mine !== w) return;
				const last = () => end(code ?? c ?? 0);
				// Messages the worker posted before it ended are delivered first, but a turn later.
				setTimeout(() => (inspector ? void inspector.ended().then(last) : last()), 0);
			});
			mine.onMessage((m) => {
				if (mine !== w) return;
				// The program can get at the worker's port. What makes no sense ends it, and nothing else.
				try {
					take(m);
				} catch {
					end(1);
				}
			});
		};
		/** What the program wrote while the guest was still writing: it goes together then, or before what comes next. */
		let output: { op: number; fd: number; parts: Uint8Array[]; bytes: number } | undefined;
		let writing = 0;
		const flushOutput = (): void => {
			if (!output) return;
			const { op, fd, parts, bytes } = output;
			output = undefined;
			let args = parts[0]!;
			if (parts.length > 1) {
				// Each starts with the descriptor (kwcmd.c, op 68).
				args = new Uint8Array(4 + bytes);
				args.set(parts[0]!.subarray(0, 4));
				let at = 4;
				for (const p of parts) {
					args.set(p.subarray(4), at);
					at += p.length - 4;
				}
			}
			writing++;
			fsCall(op, args).then((a) => { if (a.errno) w.post({ t: "outerr", fd, errno: a.errno }); }, swallow).finally(() => {
				if (!--writing) flushOutput();
			});
		};
		const take = (m: any): void => {
			if (output && (m.t !== "outfd" || m.fd !== output.fd || output.bytes + m.args.length > MAX_OUTPUT)) flushOutput();
			switch (m.t) {
				case "again": {
					if (init.again) break;
					// The options ask for another kind of worker (flags.ts): it starts over there.
					const was = w;
					try {
						w = opts.spawn(m.needs);
					} catch (e) { // an option the platform does not take: the program's fault, not this process's
						err.write(`${(e as Error).message}\n`).catch(swallow);
						return end(9);
					}
					attach(w);
					was.terminate();
					init.again = true;
					w.post(init);
					break;
				}
				case "fs": {
					if (m.sync) fsCall(m.op, m.args).then((a) => answer(m.id, a.errno, a.data), () => answer(m.id, EIO, new Uint8Array(0)));
					else request(m.id, m.op, m.args);
					break;
				}
				case "direct": {
					const none = (errno: number) => answer(m.id, errno, new Uint8Array(0));
					if (!mayDirect) return none(ENODEV);
					const shared = ctx.shared!;
					const proof = crypto.getRandomValues(new Uint8Array(16));
					fsCall(AREA_OP, proof).then(async (a) => {
						if (a.errno) return none(a.errno);
						const place = await shared.place(u32(a.data), proof);
						if (!place?.writable) return none(ENODEV);
						directPin = place;
						answer(m.id, 0, encodePlace(place));
					}).catch(() => none(EIO));
					break;
				}
				case "fsbatch":
					for (const r of m.requests) request(r.id, r.op, r.args);
					break;
				case "fsmany": {
					// Several requests on their way at once, one answer: for each, u32 errno, u32 length, the bytes.
					// A worker thread's (workers-host.ts) goes back as its other answers do.
					const reply = (errno: number, data: Uint8Array) => (typeof m.id === "number" ? answer(m.id, errno, data) : w.post({ t: "fsres", id: m.id, errno, data }));
					Promise.all((m.requests as [number, Uint8Array][]).map(([op, args]) => fsCall(op, args))).then(
						(all) => {
							const data = new Uint8Array(all.reduce((n, a) => n + 8 + a.data.length, 0));
							const view = new DataView(data.buffer);
							let at = 0;
							for (const a of all) {
								view.setUint32(at, a.errno, true);
								view.setUint32(at + 4, a.data.length, true);
								data.set(a.data, at + 8);
								at += 8 + a.data.length;
							}
							reply(0, data);
						},
						() => reply(EIO, new Uint8Array(0)),
					);
					break;
				}
				case "v8option": {
					const reply = (known: boolean) => (typeof m.id === "number" ? answer(m.id, known ? 0 : EIO, new Uint8Array(0)) : w.post({ t: "fsres", id: m.id, errno: known ? 0 : EIO, data: new Uint8Array(0) }));
					(opts.isEngineOption?.(String(m.name)) ?? Promise.resolve(true)).then(reply, () => reply(true));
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
				case "outfd":
					// stdio.ts: in order with the "fs" requests. It hears of failures only.
					output ??= { op: m.op, fd: m.fd, parts: [], bytes: 0 };
					output.parts.push(m.args);
					output.bytes += m.args.length - 4;
					if (!writing) flushOutput();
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
				case "inspect":
					if (!w.inspect) break;
					inspector ??= createInspector({
						target: w.inspect, version: String(m.version),
						send: (data) => void ctx.svc!.send(data).catch(swallow),
						stderr: (text) => void err.write(text).catch(swallow),
						post: (r) => { if (!done) w.post(r); },
					});
					inspector.message(m);
					break;
			}
		};

		/** The last channel, the last thread, and the channel of a SIGINT that is looked out for: -1 when it came. */
		const ids = new Int32Array(new SharedArrayBuffer(12));
		ctx.svc?.onEvent((data) => {
			if (data[4] === EV.DATA && Atomics.load(ids, 2) > 0) {
				const id = u32(data);
				if (Atomics.compareExchange(ids, 2, id, -1) === id) return;
			}
			if (!inspector?.event(data)) w.post({ t: "svcev", data });
		});
		const init: InitMessage = {
			t: "init", argv: [...ctx.args], argv0: ctx.argv0, env: { ...ctx.env }, cwd: ctx.cwd, pid: ctx.pid, uid: ctx.uid, gid: ctx.gid,
			isTTY: { ...ctx.isTTY }, stdioTypes: ctx.stdioTypes, rows: ctx.rows, cols: ctx.cols, sab, svc: !!ctx.svc, direct: mayDirect ? { memory: ctx.shared!.memory, table: ctx.shared!.table } : undefined, ids: ids.buffer, inspect: !!w.inspect,
			scope: Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join(""),
		};
		attach(w);
		w.post(init);
	});
}
