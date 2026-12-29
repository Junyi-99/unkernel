// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Whether a thread that is about to sleep should look for its event a little
// longer first. Waking a thread costs 2 to 15 us or more, several times per
// round trip, and two threads that take turns do nothing else. As KVM's halt
// polling does, it looks at what the last waits took: spin only after a short
// one, and stop once spinning found nothing twice in a row.

/**
 * The longest spin, and what counts as a short wait. Both ends of a round trip
 * spin, and each only while the whole trip is shorter than this: with 0.2 a
 * server whose threads wake slowly (0.45 ms a trip) often stayed slow, 1 was no
 * better than 0.5 (2026-12-29).
 */
export const SPIN_MS = 0.5;
// Taken now: a program in the same realm (nodecompat) can replace the global ones.
const now = performance.now.bind(performance);
const pause = (Atomics as { pause?: (n?: number) => void }).pause;
/** With few processors the thread that is waited for may need this one. */
const enough = ((globalThis as { navigator?: { hardwareConcurrency?: number } }).navigator?.hardwareConcurrency ?? 1) >= 4;

export class SpinWait {
	#misses = 2;
	#since = 0;

	/** Spin until `ready()`, at most `maxMs`: whether it is. False at once where spinning does not pay. */
	spin(ready: () => boolean, maxMs = SPIN_MS): boolean {
		this.#since = now();
		if (this.#misses >= 2 || !enough || !(maxMs > 0)) return false;
		const end = this.#since + Math.min(maxMs, SPIN_MS);
		do {
			for (let i = 0; i < 32; i++) {
				if (ready()) {
					this.#misses = 0;
					return true;
				}
				pause?.();
			}
		} while (now() < end);
		this.#misses++;
		return false;
	}

	/** The sleep after a spin() that returned false is over. */
	slept(): void {
		if (now() - this.#since < SPIN_MS) this.#misses = 0;
	}
}
