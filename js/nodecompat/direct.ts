// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Synchronous file system calls straight from the program's worker to the
// guest process that stands for it (kwcmd), in memory both can see. The other
// way (runtime.ts blocking()) goes by the page's thread, the kernel's worker
// and the guest's vsock, and wakes a thread at each.
//
// kwcmd makes a memfd of AREA_SIZE bytes, maps it and exports it with
// /dev/kwshm; the kernel's memory is a SharedArrayBuffer (more than one CPU),
// so its pages can be used here in place. The page's thread asks for it with
// FSREQ op 70 (AREA: 16 random bytes -> u32 export id; one per process, the same
// id when asked again; ENOSYS/EINVAL/ENODEV: there is none, use the other way).
//
// The area, little-endian, i32 words:
//   0 STATE   below
//   1 OP      the FSREQ op
//   2 LENGTH  bytes at DATA: of the arguments, then of the answer
//   3 ERRNO   of the answer; OTHER_WAY (-1): nothing was done, ask the other way
//   4 to 7    AREA's random bytes: the export is this process's, and not
//             another's whose id it only names
//   DATA (byte 64 to the end)  the op's arguments, then the answer's bytes
//             (both as in FSREQ and FSRESP, without id, op and errno)
//
// STATE:
//   0 ASLEEP    kwcmd does not look here: use the other way
//   1 LOOKING   kwcmd looks here, or will very soon
//   2 ASKED     the program: a request is there        (CAS 1 -> 2)
//   3 TAKEN     kwcmd: it runs it                      (CAS 2 -> 3)
//   4 ANSWERED  kwcmd: the answer is there             (store)
//   5 LEFT      kwcmd: as 4, but it stopped looking    (CAS 4 -> 5)
// The program, once it has copied the answer: CAS 4 -> 1, or, at 5, store 0.
// kwcmd starts to look: CAS 0 -> 1 (at 4 and 5 the program has yet to read:
// it may look on while it is 4, and leaves it alone at 5). It stops: CAS 1 -> 0,
// and if that fails because of an ASKED, it serves that first. So a request is
// never left behind. The program takes back an ASKED that nobody took for a
// while (CAS 2 -> 0, ... then the other way): kwcmd may be busy elsewhere.
//
// kwcmd starts to look after it has answered an FSREQ whose op has SYNC_FLAG
// (0x8000) set, which the host sets on a blocked program's requests once the
// area is there. It looks for at most 0.5 ms after the last answer, and not
// at all while looking did not pay (as js/core/spin.ts). While it serves one
// request after another it still sees to its other input at least every 2 ms,
// with STATE left at LOOKING. Requests that may wait for others (fs_may_wait())
// and answers that do not fit get OTHER_WAY, before anything was done: a READ
// is not to move the file's offset twice.
//
// Order: what the program posted before (output, asynchronous calls) must be
// at the guest first, so after any other message the next call goes the other way.

import { SHARE_SLOTS, type ShmPlace } from "../core/shm.ts";

export const AREA_OP = 70;
export const SYNC_FLAG = 0x8000;
export const AREA_SIZE = 256 * 1024;
export const DATA = 64;
export const OTHER_WAY = -1;

/** What of the host's the program's worker needs (InitMessage.direct). */
export interface DirectMemory {
	memory: SharedArrayBuffer;
	table: SharedArrayBuffer;
}

/** The host's answer to { t: "direct" }: slot, token, number of runs, then each run's offset, address and length. */
export function encodePlace(p: ShmPlace): Uint8Array {
	const n = p.runOff.length, out = new Float64Array(3 + 3 * n);
	out.set([p.slot, p.token, n]);
	for (let i = 0; i < n; i++) out.set([p.runOff[i]!, p.runAddr[i]!, p.runLen[i]!], 3 + 3 * i);
	return new Uint8Array(out.buffer);
}

/** The worker is gone, perhaps with its pin held: the kernel would wait for it (shm.ts PIN_WAIT_MS). */
export function dropPin(table: SharedArrayBuffer, { slot, token }: { slot: number; token: number }): void {
	const pin = new Int32Array(table, SHARE_SLOTS * 4, SHARE_SLOTS);
	if (Atomics.compareExchange(pin, slot, token, 0) === token) Atomics.notify(pin, slot);
}

/** The ops that go this way: plain file system calls. */
export const isDirect = (op: number): boolean => op >= 1 && op <= 26 || op >= 32 && op <= 38;

const ASLEEP = 0, LOOKING = 1, ASKED = 2, TAKEN = 3, ANSWERED = 4, LEFT = 5;
/** Spin this long for an answer, then look every now and then: nothing wakes this thread. */
const SPIN_MS = 1;
/** Nobody took the request for this long: take it back. */
const TAKE_MS = 5;
const EIO = 5;
// The program can replace the global ones.
const { load, store, compareExchange, wait, notify } = Atomics;
const { apply } = Reflect;
const Bytes = Uint8Array, Words = Int32Array, { subarray, set } = Object.getPrototypeOf(Uint8Array.prototype) as Uint8Array;
/** Copy n bytes. What is given to set() and subarray() here sees all of the guest's memory. */
const move = (to: Uint8Array, at: number, from: Uint8Array, start: number, n: number): void =>
	apply(set, to, [apply(subarray, from, [start, start + n]), at]);
const pause = (Atomics as { pause?: (n?: number) => void }).pause;
const now = performance.now.bind(performance);

/** The program's end. */
export class DirectCalls {
	#mem: Uint8Array;
	#words: Int32Array;
	#tok: Int32Array;
	#pin: Int32Array;
	#slot: number;
	#token: number;
	#runs: [off: number, addr: number, len: number][] = [];
	/** An answer was not read to its end (something threw). */
	#unread = false;
	readonly stats = { calls: 0, asleep: 0, other: 0, back: 0 };

	/** Throws where the pages are not all in what this thread sees of the memory. */
	constructor(m: DirectMemory, place: Uint8Array) {
		const p = new Float64Array(place.slice().buffer), n = p[2]!;
		this.#slot = p[0]!;
		this.#token = p[1]!;
		let size = 0;
		for (let i = 0; i < n; i++) {
			const [off, addr, len] = [p[3 + 3 * i]!, p[4 + 3 * i]!, p[5 + 3 * i]!];
			if (off !== size || addr + len > m.memory.byteLength) throw new RangeError("the area is not in reach");
			this.#runs.push([off, addr, len]);
			size += len;
		}
		if (size < AREA_SIZE) throw new RangeError("the area is too small");
		this.#mem = new Bytes(m.memory);
		this.#words = new Words(m.memory, this.#runs[0]![1], DATA / 4);
		this.#tok = new Words(m.table, 0, SHARE_SLOTS);
		this.#pin = new Words(m.table, SHARE_SLOTS * 4, SHARE_SLOTS);
	}

	/** Do `f` while the guest cannot free the pages; false: they are gone. */
	#pinned(f: () => void): boolean {
		const slot = this.#slot, token = this.#token;
		if (compareExchange(this.#pin, slot, 0, token) !== 0) return false;
		try {
			if (load(this.#tok, slot) !== token) return false;
			f();
			return true;
		} finally {
			compareExchange(this.#pin, slot, token, 0);
			if (load(this.#tok, slot) !== token) notify(this.#pin, slot);
		}
	}

	/** Copy between `data` and the area at DATA. */
	#copy(data: Uint8Array, out: boolean): void {
		let at = 0;
		for (const [off, addr, len] of this.#runs) {
			if (at === data.length) return;
			const from = DATA + at - off;
			if (from >= len) continue;
			const n = Math.min(data.length - at, len - from);
			if (out) move(data, at, this.#mem, addr + from, n);
			else move(this.#mem, addr + from, data, at, n);
			at += n;
		}
	}

	/** Run the call; undefined: it was not done, ask the other way. */
	call(op: number, args: Uint8Array): { errno: number; data: Uint8Array } | undefined {
		const w = this.#words;
		if (this.#unread) this.#pinned(() => {
			if (compareExchange(w, 0, ANSWERED, LOOKING) !== ANSWERED) compareExchange(w, 0, LEFT, ASLEEP);
			this.#unread = load(w, 0) === TAKEN || load(w, 0) === ASKED;
		});
		if (this.#unread || load(w, 0) !== LOOKING || args.length > AREA_SIZE - DATA) {
			this.stats.asleep++;
			return undefined;
		}
		let asked = false;
		if (!this.#pinned(() => {
			w[1] = op;
			w[2] = args.length;
			this.#copy(args, false);
			asked = compareExchange(w, 0, LOOKING, ASKED) === LOOKING;
		}) || !asked) {
			this.stats.asleep++;
			return undefined;
		}
		this.#unread = true;
		const start = now();
		let state: number;
		for (;;) {
			for (let i = 0; i < 64 && (state = load(w, 0)) !== ANSWERED && state !== LEFT; i++) pause?.();
			if (state! === ANSWERED || state! === LEFT) break;
			const took = now() - start;
			if (took < SPIN_MS) continue;
			if (load(this.#tok, this.#slot) !== this.#token) return { errno: EIO, data: new Uint8Array(0) };
			if (state! === ASKED && took > TAKE_MS) {
				let back = false;
				this.#pinned(() => { back = compareExchange(w, 0, ASKED, ASLEEP) === ASKED; });
				if (back) {
					this.#unread = false;
					this.stats.back++;
					return undefined;
				}
			}
			// In proportion, so that a call takes little longer than it does.
			wait(w, 0, state!, Math.min(took / 16, 4));
		}
		let errno = EIO, data = new Uint8Array(0);
		this.#pinned(() => {
			errno = w[3]!;
			const n = w[2]!;
			if (errno !== OTHER_WAY && n >= 0 && n <= AREA_SIZE - DATA) {
				data = new Uint8Array(n);
				this.#copy(data, true);
			}
			if (compareExchange(w, 0, ANSWERED, LOOKING) !== ANSWERED) store(w, 0, ASLEEP);
			this.#unread = false;
		});
		if (errno === OTHER_WAY) {
			this.stats.other++;
			return undefined;
		}
		this.stats.calls++;
		return { errno, data };
	}
}
