// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The host end of nested workers (worker_threads in the guest's program).
//
// A nested worker runs the same runtime (runtime.ts) as the worker the host
// started, and its file system calls, processes and sockets are those of the
// same guest process. It does not talk to the worker that created it for that
// (which may be blocked in a synchronous call of its own, or waiting on the
// nested one): the creator hands the host one end of a MessageChannel
// ("wk-open", with the nested worker's blocking buffer), the nested worker
// holds the other end, and this wrapper around the host's WorkerHandle turns
// what arrives on it into the messages host.ts already understands:
//
//   nested worker --port--> serveWorkers() --msg--> host.ts session (fsCall)
//        ^ answer: written into its own blocking buffer or sent on its port
//
// A blocking call of a nested worker becomes an asynchronous request with an
// id of the form "w<n>:<id>", whose answer (a "fsres" message with that id) is
// intercepted on its way back. The channels of the process and socket service
// (svc.ts) are numbered for the whole program (InitMessage.ids), so their
// frames pass as they are; a worker says which numbers it takes ("wk-chan"),
// and their events go to it. Other messages are forwarded with the worker's
// number in `wid`, and a message to the host with a `wid` is routed to that
// worker.
//
// A worker can end at any moment (worker.terminate()), without a word: the
// files and channels it leaves open are closed here, as Node's C++ does. Node's
// ports tell of it; a browser's do not, there the page does (over()).

import type { WorkerHandle } from "./host.ts";
import { Args, OP } from "./protocol.ts";
import { EV, FSOP, SVCOP } from "./svc.ts";

/** What a MessagePort is here (Node's and the browser's both fit). */
interface PortLike {
	onmessage: ((e: { data: any }) => void) | null;
	postMessage(msg: unknown, transfer?: Transferable[]): void;
	close(): void;
	unref?(): void;
	addEventListener?(type: "close", cb: () => void): void;
}

interface Child {
	wid: number;
	/** Its threadId. */
	thread: number;
	port: PortLike;
	sab: SharedArrayBuffer;
	/** Answers too big for the blocking buffer, waiting for their "fetch". */
	stash: Map<number, Uint8Array>;
	/** The descriptors it has open, and its channels. */
	fds: Set<number>;
	channels: Set<number>;
	ended: boolean;
	/** For a thread with a limit of memory: it is gone. */
	release?: () => void;
}
interface Route { child: Child; id: number; sync: boolean; op: number }

/** The requests that answer with a new descriptor. */
const OPENS = new Set<number>([OP.OPEN, FSOP.PAIR, FSOP.DUPFD]);

const u32 = (p: Uint8Array, at = 0): number => new DataView(p.buffer, p.byteOffset, p.length).getUint32(at, true);

/** `limited`: a thread with a limit of memory of its own is there, until what it returns is called. */
export function serveWorkers(inner: WorkerHandle, limited?: () => () => void): WorkerHandle & { over(thread: number): void } {
	let deliver: ((m: any) => void) | undefined;
	let nextWid = 1;
	const children = new Map<number, Child>();
	/** Requests in flight: "w<n>:<id>" -> who asked. */
	const routes = new Map<string, Route>();
	/** Channels of the service that are a nested worker's. */
	const owners = new Map<number, Child>();
	/** Channels on their way from one thread to another, with the events that have come for them. */
	const passing = new Map<number, any[]>();
	let closed = false;

	function open({ thread, port, sab, limits }: { thread: number; port: PortLike; sab: SharedArrayBuffer; limits?: unknown }): void {
		if (!(port instanceof MessagePort && sab instanceof SharedArrayBuffer)) throw new TypeError("not a thread's");
		const child: Child = { wid: nextWid++, thread, port, sab, stash: new Map(), fds: new Set(), channels: new Set(), ended: false, release: limits === true ? limited?.() : undefined };
		children.set(child.wid, child);
		port.unref?.();
		// The program can have made up what comes here.
		port.onmessage = (e) => {
			try {
				onChild(child, e.data);
			} catch {
				end(child);
				port.close();
			}
		};
		port.addEventListener?.("close", () => end(child));
	}

	const closeFd = (fd: number) => deliver?.({ t: "fs", id: "closed", op: OP.CLOSE, args: new Args().u32(fd).done(), sync: false });
	/** `child` undefined: the thread the host started. */
	const own = (child: Child | undefined, id: number) => {
		owners.get(id)?.channels.delete(id);
		if (child) {
			owners.set(id, child);
			child.channels.add(id);
		} else owners.delete(id);
		const events = passing.get(id);
		passing.delete(id);
		for (const m of events ?? []) event(m);
	};
	const disown = (child: Child, id: number) => {
		owners.delete(id);
		child.channels.delete(id);
	};
	/** An event of the process and socket service, for the thread whose channel it is. */
	function event(m: any, transfer?: Transferable[]): void {
		const id = u32(m.data);
		const events = passing.get(id);
		if (events) return void events.push(m);
		const owner = owners.get(id);
		// A connection a server of a thread's took, or a socket sent to it, is that thread's too.
		if (m.data[4] === EV.ACCEPTED || m.data[4] === EV.HANDLE) own(owner, u32(m.data, 5));
		(owner ? owner.port.postMessage.bind(owner.port) : inner.post.bind(inner))(m, transfer);
	}
	/** What a thread says about channels: this one is mine, I give this one up (svc.ts pass()), this came to me for another's. */
	function onChannel(child: Child | undefined, m: any): boolean {
		if (m.t === "wk-chan") own(child, m.id);
		else if (m.t === "wk-pass") {
			// (Not if the one that gets it was faster.)
			if (owners.get(m.id) !== child) return true;
			child?.channels.delete(m.id);
			owners.delete(m.id);
			passing.set(m.id, []);
		} else if (m.t === "wk-late") event({ t: "svcev", data: m.data });
		else return false;
		return true;
	}
	function end(child: Child): void {
		if (child.ended) return;
		child.ended = true;
		child.release?.();
		children.delete(child.wid);
		if (closed) return;
		for (const fd of child.fds) closeFd(fd);
		for (const id of child.channels) {
			owners.delete(id);
			const free = new Uint8Array(5);
			new DataView(free.buffer).setUint32(0, id, true);
			free[4] = SVCOP.FREE;
			deliver?.({ t: "svc", data: free });
		}
	}

	function onChild(child: Child, m: any): void {
		if (onChannel(child, m)) return;
		const ask = (op: number, message: object) => {
			const key = `w${child.wid}:${m.id}`;
			routes.set(key, { child, id: m.id, sync: !!m.sync, op });
			deliver?.({ ...message, id: key });
		};
		switch (m.t) {
			case "wk-open":
				open(m);
				break;
			case "wk-fd":
				// A descriptor it does not own (trackUnmanagedFds: false, or sent to another thread), or does from now on.
				if (m.mine) child.fds.add(m.fd);
				else child.fds.delete(m.fd);
				break;
			case "fs":
				// When asked, not when done: the number can be another file's by then.
				if (m.op === OP.CLOSE) child.fds.delete(u32(m.args));
				ask(m.op, { t: "fs", op: m.op, args: m.args, sync: false });
				break;
			case "fsbatch":
				for (const r of m.requests) onChild(child, { t: "fs", ...r, sync: false });
				break;
			case "fsmany":
				m.sync = true;
				ask(0, { t: "fsmany", requests: m.requests });
				break;
			case "v8option":
				m.sync = true;
				ask(0, { t: "v8option", name: m.name });
				break;
			case "fetch": {
				const data = child.stash.get(m.id);
				child.stash.delete(m.id);
				if (data) new Uint8Array(m.sab, 8, data.length).set(data);
				const c2 = new Int32Array(m.sab, 0, 1);
				Atomics.store(c2, 0, 1);
				Atomics.notify(c2, 0);
				break;
			}
			case "exit":
				break; // the host session ends with the worker it started
			case "svc":
				if (m.data[4] === SVCOP.FREE) disown(child, u32(m.data));
				deliver?.(m);
				break;
			default:
				deliver?.({ ...m, wid: child.wid });
		}
	}

	function answer(r: Route, m: any): void {
		if (OPENS.has(r.op) && !m.error && !m.errno) {
			const fd = u32(m.data);
			if (r.child.ended) return void closeFd(fd);
			r.child.fds.add(fd);
		}
		if (!r.sync) {
			r.child.port.postMessage({ t: "fsres", id: r.id, errno: m.errno, data: m.data, error: m.error });
			return;
		}
		const sab = r.child.sab;
		const ctl = new Int32Array(sab, 0, 4);
		const room = sab.byteLength - 16;
		if (m.error) {
			ctl[1] = 5; // EIO
			ctl[2] = 0;
			ctl[3] = 0;
		} else {
			const data: Uint8Array = m.data;
			ctl[1] = m.errno;
			ctl[2] = data.length;
			if (data.length <= room) {
				new Uint8Array(sab, 16, data.length).set(data);
				ctl[3] = 0;
			} else {
				r.child.stash.set(r.id, data);
				ctl[3] = 1;
			}
		}
		Atomics.store(ctl, 0, r.id);
		Atomics.notify(ctl, 0);
	}

	return {
		post(msg: any, transfer) {
			if (msg && msg.t === "fsres" && typeof msg.id === "string") {
				const r = routes.get(msg.id);
				routes.delete(msg.id);
				if (r && !closed) answer(r, msg);
				return;
			}
			if (msg && msg.t === "svcev") return event(msg, transfer);
			if (msg && typeof msg.wid === "number") {
				const { wid, ...rest } = msg;
				children.get(wid)?.port.postMessage(rest, transfer);
				return;
			}
			inner.post(msg, transfer);
		},
		onMessage(cb) {
			deliver = cb;
			inner.onMessage((m) => {
				try {
					if (m.t === "wk-open") return open(m);
					if (onChannel(undefined, m)) return;
				} catch {
					return inner.terminate(); // as above
				}
				cb(m);
			});
		},
		onExit: (cb) => inner.onExit(cb),
		onError: (cb) => inner.onError(cb),
		inspect: inner.inspect,
		over(thread) {
			for (const c of children.values()) if (c.thread === thread) end(c);
		},
		terminate() {
			closed = true;
			for (const c of children.values()) c.port.close();
			children.clear();
			inner.terminate();
		},
	};
}
