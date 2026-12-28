// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The host end of nested workers (worker_threads in the guest's program).
//
// A nested worker runs the same runtime (runtime.ts) as the worker the host
// started, and its file system calls go to the same guest process. It does
// not talk to the worker that created it for that (which may be blocked in
// a synchronous call of its own, or waiting on the nested one): the creator
// hands the host one end of a MessageChannel ("wk-open", with the nested
// worker's blocking buffer), the nested worker holds the other end, and
// this wrapper around the host's WorkerHandle turns what arrives on it into
// the messages host.ts already understands:
//
//   nested worker --port--> serveWorkers() --msg--> host.ts session (fsCall)
//        ^ answer: written into its own blocking buffer or sent on its port
//
// host.ts is not changed for it: a blocking call of a nested worker becomes
// an asynchronous request with an id of the form "w<n>:<id>", whose answer
// (a "fsres" message with that id) is intercepted on its way back.
// "out" is forwarded as it is. Other message types are forwarded with the
// worker's number in `wid`, and a message to the host with a `wid` is
// routed to that worker, so that services added to the host later (sockets,
// processes) work from nested workers too.

import type { WorkerHandle } from "./host.ts";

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
	port: PortLike;
	sab: SharedArrayBuffer;
	/** Answers too big for the blocking buffer, waiting for their "fetch". */
	stash: Map<number, Uint8Array>;
}

export function serveWorkers(inner: WorkerHandle): WorkerHandle {
	let deliver: ((m: any) => void) | undefined;
	let nextWid = 1;
	const children = new Map<number, Child>();
	/** Requests in flight: "w<n>:<id>" -> who asked. */
	const routes = new Map<string, { child: Child; id: number; sync: boolean }>();
	let closed = false;

	function open(port: PortLike, sab: SharedArrayBuffer): void {
		const child: Child = { wid: nextWid++, port, sab, stash: new Map() };
		children.set(child.wid, child);
		port.unref?.();
		port.onmessage = (e) => onChild(child, e.data);
		port.addEventListener?.("close", () => children.delete(child.wid));
	}

	function onChild(child: Child, m: any): void {
		switch (m.t) {
			case "wk-open":
				open(m.port, m.sab);
				break;
			case "fs": {
				const key = `w${child.wid}:${m.id}`;
				routes.set(key, { child, id: m.id, sync: !!m.sync });
				deliver?.({ t: "fs", id: key, op: m.op, args: m.args, sync: false });
				break;
			}
			case "fsbatch":
				for (const r of m.requests) onChild(child, { t: "fs", ...r, sync: false });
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
			default:
				deliver?.({ ...m, wid: child.wid });
		}
	}

	function answer(r: { child: Child; id: number; sync: boolean }, m: any): void {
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
		Atomics.store(ctl, 0, 1);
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
				if (m && m.t === "wk-open") open(m.port, m.sab);
				else cb(m);
			});
		},
		onExit: (cb) => inner.onExit(cb),
		onError: (cb) => inner.onError(cb),
		terminate() {
			closed = true;
			for (const c of children.values()) c.port.close();
			children.clear();
			inner.terminate();
		},
	};
}
