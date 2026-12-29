// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The program's end of js/nodecompat/direct.ts, against a thread that plays kwcmd.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { Worker } from "node:worker_threads";
import { SHARE_SLOTS } from "../js/core/shm.ts";
import { AREA_SIZE, DATA, DirectCalls, dropPin, encodePlace } from "../js/nodecompat/direct.ts";

const PAGE = 4096, PAGES = AREA_SIZE / PAGE, SLOT = 3, TOKEN = 7;
// The area's pages lie backwards in the memory: nothing may take them for one piece.
const place = {
	slot: SLOT, token: TOKEN, size: AREA_SIZE, writable: true,
	runOff: Float64Array.from({ length: PAGES }, (_, i) => i * PAGE), runAddr: Uint32Array.from({ length: PAGES }, (_, i) => (PAGES - i) * PAGE),
	runLen: Float64Array.from({ length: PAGES }, () => PAGE),
};
// Ops: 1 echoes backwards, 2 OTHER_WAY, 3 answers late, 4 answers and leaves, 5 is EACCES with no bytes. It leaves now and then on its own.
const guest = `
const { workerData: { memory, mode } } = require("node:worker_threads");
const P = ${PAGE}, N = ${PAGES}, D = ${DATA}, w = new Int32Array(memory, N * P, 16), m = new Uint8Array(memory);
const at = (i) => (N - Math.floor(i / P)) * P + i % P;
const nap = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
if (mode === "busy") { Atomics.store(w, 0, 1); nap(1e6); }
for (let n = 1;; n++) {
	if (Atomics.compareExchange(w, 0, 0, 1) > 1 && Atomics.load(w, 0) !== 4) { nap(0.01); continue; }
	for (let i = 0; i < 3000; i++) {
		if (Atomics.compareExchange(w, 0, 2, 3) !== 2) continue;
		const op = w[1], len = w[2], b = new Uint8Array(len);
		for (let j = 0; j < len; j++) b[j] = m[at(D + j)];
		if (op === 3) nap(20);
		b.reverse();
		w[3] = op === 2 ? -1 : op === 5 ? 13 : 0;
		w[2] = op === 5 ? 0 : len;
		for (let j = 0; j < w[2]; j++) m[at(D + j)] = b[j];
		Atomics.store(w, 0, 4);
		if (op === 4) Atomics.compareExchange(w, 0, 4, 5);
		i = 0;
	}
	if (Atomics.compareExchange(w, 0, 1, 0) !== 1) Atomics.compareExchange(w, 0, 4, 5);
}`;
const workers: Worker[] = [];
after(() => Promise.all(workers.map((w) => w.terminate())));
async function start(mode = "") {
	const memory = new SharedArrayBuffer((PAGES + 2) * PAGE), table = new SharedArrayBuffer(SHARE_SLOTS * 8);
	new Int32Array(table)[SLOT] = TOKEN;
	const w = new Worker(guest, { eval: true, workerData: { memory, mode } });
	workers.push(w);
	await new Promise((r) => w.once("online", r));
	const direct = new DirectCalls({ memory, table }, encodePlace(place));
	/** As runtime.ts does: again until it is taken here. */
	const call = (op: number, args: Uint8Array) => {
		for (const end = Date.now() + 5000; Date.now() < end;) {
			const a = direct.call(op, args);
			if (a) return a;
		}
		throw new Error("never taken");
	};
	return { memory, table, direct, call, state: new Int32Array(memory, PAGES * PAGE, 4) };
}
const bytes = (n: number, seed = 0) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + seed) & 255);

test("direct calls: arguments and answers of every size, over scattered pages", async () => {
	const { call } = await start();
	for (const n of [0, 1, 3, PAGE - DATA - 1, PAGE - DATA, PAGE - DATA + 1, 3 * PAGE + 5, AREA_SIZE - DATA])
		assert.deepEqual(call(1, bytes(n)), { errno: 0, data: bytes(n).reverse() }, `${n} bytes`);
	assert.deepEqual(call(5, bytes(9)), { errno: 13, data: new Uint8Array(0) });
	assert.deepEqual(call(3, bytes(9)).data, bytes(9).reverse(), "an answer that takes long");
});

test("direct calls: what does not go this way", async () => {
	const { direct, call, table, state } = await start();
	call(1, bytes(1));
	assert.equal(direct.call(1, new Uint8Array(AREA_SIZE)), undefined, "too big");
	const { other } = direct.stats;
	for (let i = 0; i < 1000 && direct.stats.other === other; i++) assert.equal(direct.call(2, bytes(4)), undefined);
	assert.equal(direct.stats.other, other + 1, "OTHER_WAY");
	assert.deepEqual(call(1, bytes(5)).data, bytes(5).reverse(), "and the next call works");
	Atomics.store(new Int32Array(table), SLOT, 0); // the guest process is gone
	for (let i = 0; i < 100; i++) assert.equal(direct.call(1, bytes(4)), undefined, "no token");
	assert.equal(new Int32Array(table)[SHARE_SLOTS + SLOT], 0, "not left pinned");
	assert.ok(state.length);
	// The slot is another's now: neither end touches its pin.
	const words = new Int32Array(table);
	words[SLOT] = TOKEN + 1;
	words[SHARE_SLOTS + SLOT] = TOKEN + 1;
	assert.equal(direct.call(1, bytes(4)), undefined);
	dropPin(table, place);
	assert.equal(words[SHARE_SLOTS + SLOT], TOKEN + 1);
	words[SHARE_SLOTS + SLOT] = TOKEN;
	dropPin(table, place);
	assert.equal(words[SHARE_SLOTS + SLOT], 0, "a pin left behind");
});

test("direct calls: a program that replaces the engine's functions does not see the memory", async () => {
	const { call, memory } = await start();
	const proto = Object.getPrototypeOf(Uint8Array.prototype), { set, subarray } = proto, { wait } = Atomics;
	const seen: unknown[] = [];
	try {
		proto.set = function (this: Uint8Array, ...a: any) { seen.push(this.buffer); return set.apply(this, a); };
		proto.subarray = function (this: Uint8Array, ...a: any) { seen.push(this.buffer); return subarray.apply(this, a); };
		Atomics.wait = ((...a: any) => { seen.push(a[0].buffer); return (wait as any)(...a); }) as any;
		assert.equal(call(3, bytes(3 * PAGE)).errno, 0);
	} finally {
		Object.assign(proto, { set, subarray });
		Atomics.wait = wait;
	}
	assert.ok(!seen.includes(memory));
});

test("direct calls: a request nobody takes is taken back", async () => {
	const { direct, state } = await start("busy");
	while (Atomics.load(state, 0) !== 1);
	assert.equal(direct.call(1, bytes(4)), undefined);
	assert.equal(direct.stats.back, 1);
	assert.equal(Atomics.load(state, 0), 0);
	assert.equal(direct.call(1, bytes(4)), undefined, "asleep now");
});

test("direct calls: none is lost or answered twice while the other end comes and goes", async () => {
	const { call, direct } = await start();
	const end = Date.now() + 3000;
	let n = 0;
	for (; Date.now() < end; n++) {
		const a = bytes(1 + n % 300, n);
		assert.deepEqual(call(n % 5 ? 1 : 4, a).data, a.slice().reverse(), `call ${n}`);
		if (n % 97 === 0) for (const t = performance.now() + 0.3; performance.now() < t;);
	}
	assert.equal(direct.stats.calls, n);
	assert.ok(n > 1000, `${n} calls`);
});
