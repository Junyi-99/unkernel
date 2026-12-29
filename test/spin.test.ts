// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
import assert from "node:assert/strict";
import { availableParallelism } from "node:os";
import { test } from "node:test";
import { SPIN_MS, SpinWait } from "../js/core/spin.ts";

const sleep = (ms: number) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const looks = (s: SpinWait, found = false, maxMs?: number) => {
	let n = 0;
	const r = s.spin(() => (n++, found), maxMs);
	assert.equal(r, found && n > 0);
	return n > 0;
};

test("SpinWait: spins only after a short wait, and stops when it finds nothing", { skip: availableParallelism() < 4 }, () => {
	const s = new SpinWait();
	assert.equal(looks(s), false, "not before anything is known");
	sleep(SPIN_MS * 10);
	s.slept();
	assert.equal(looks(s), false, "not after a long wait");
	s.slept();
	assert.equal(looks(s, true), true, "after a short one");
	assert.equal(looks(s, true, 0), false, "not when a timer is due");
	assert.equal(looks(s), true);
	assert.equal(looks(s), true);
	assert.equal(looks(s), false, "not after two misses");
});
