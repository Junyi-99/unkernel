// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// What libuv does for a Node program and a browser's worker does not: timers
// that can be ref'd and unref'd, setImmediate and nextTick, and knowing
// when nothing is left to wait for, so the process ends. Counted are the
// ref'd timers and immediates, and the port (the runtime's hold() on what
// it waits for from the guest). A promise of the browser's own (WebCrypto,
// say) is not seen.

export interface Loop {
	setTimeout(fn: Function, ms?: number, ...args: unknown[]): Timer;
	setInterval(fn: Function, ms?: number, ...args: unknown[]): Timer;
	setImmediate(fn: Function, ...args: unknown[]): Timer;
	clear(t: unknown): void;
	nextTick(fn: Function, ...args: unknown[]): void;
	/** The port waits for an answer, or no longer does. */
	portRef(on: boolean): void;
	/** Called each time there is nothing left to wait for. */
	onIdle(fn: () => void): void;
}

export interface Timer {
	ref(): Timer;
	unref(): Timer;
	hasRef(): boolean;
	refresh(): Timer;
	close(): Timer;
	[Symbol.toPrimitive](): number;
}

/** @param report what a callback threw: the process's uncaughtException. */
export function createLoop(report: (e: unknown) => void): Loop {
	// The worker's own, taken before the globals are replaced with these.
	const native = { setTimeout: globalThis.setTimeout.bind(globalThis), clearTimeout: globalThis.clearTimeout.bind(globalThis), queueMicrotask: globalThis.queueMicrotask.bind(globalThis) };
	let refs = 0;
	let port = false;
	let idle: (() => void) | undefined;
	let checking = false;

	// A message to ourselves: a turn of the loop without setTimeout's 4 ms.
	const channel = new MessageChannel();
	const turns: (() => void)[] = [];
	channel.port1.onmessage = () => turns.shift()?.();
	const turn = (fn: () => void) => {
		turns.push(fn);
		channel.port2.postMessage(0);
	};

	const busy = () => refs > 0 || port || ticks.length > 0;
	// Two turns apart, so that promises' reactions and what they post have run.
	function check(): void {
		if (checking || busy()) return;
		checking = true;
		turn(() => turn(() => {
			checking = false;
			if (!busy()) idle?.();
		}));
	}

	const run = (fn: Function, args: unknown[]) => {
		try {
			fn(...args);
		} catch (e) {
			report(e);
		}
	};

	let ticks: [Function, unknown[]][] = [];
	function drain(): void {
		for (let i = 0; i < ticks.length; i++) run(ticks[i]![0], ticks[i]![1]);
		ticks = [];
		check();
	}

	const never = typeof SharedArrayBuffer === "function" ? new Int32Array(new SharedArrayBuffer(4)) : undefined;
	let ids = 1;
	const live = new Map<number, Handle>();
	class Handle implements Timer {
		#id = ids++;
		#native: unknown;
		#ref = true;
		#done = false;
		#armed = 0;
		#fn: Function;
		#args: unknown[];
		#ms: number;
		#repeat: boolean;
		#immediate: boolean;
		constructor(fn: Function, ms: number, args: unknown[], repeat: boolean, immediate: boolean) {
			if (typeof fn !== "function") throw Object.assign(new TypeError('The "callback" argument must be of type function.'), { code: "ERR_INVALID_ARG_TYPE" });
			this.#fn = fn;
			this.#args = args;
			this.#ms = ms >= 1 && ms <= 2147483647 ? ms : 1;
			this.#repeat = repeat;
			this.#immediate = immediate;
			refs++;
			live.set(this.#id, this);
			this.#arm();
		}
		#arm(): void {
			const fire = () => {
				if (this.#done) return;
				if (!this.#repeat) this.#end();
				run(this.#fn.bind(this), this.#args);
				if (this.#repeat && !this.#done) this.#arm();
				check();
			};
			if (this.#immediate) return turn(fire);
			const armed = ++this.#armed;
			// A browser holds nested timers back to 4 ms, where Node's shortest is 1: those wait on shared memory instead.
			const short = this.#ms < 4 && never ? (Atomics as any).waitAsync(never, 0, 0, this.#ms) : undefined;
			if (short?.async) short.value.then(() => armed === this.#armed && fire());
			else this.#native = native.setTimeout(fire, this.#ms);
		}
		#end(): void {
			if (this.#done) return;
			this.#done = true;
			live.delete(this.#id);
			if (this.#ref) refs--;
		}
		ref(): this {
			if (!this.#ref && !this.#done) refs++;
			this.#ref = true;
			return this;
		}
		unref(): this {
			if (this.#ref && !this.#done) refs--;
			this.#ref = false;
			check();
			return this;
		}
		hasRef(): boolean {
			return this.#ref;
		}
		refresh(): this {
			if (!this.#done && !this.#immediate) {
				native.clearTimeout(this.#native as number);
				this.#arm();
			}
			return this;
		}
		close(): this {
			native.clearTimeout(this.#native as number);
			this.#end();
			check();
			return this;
		}
		[Symbol.toPrimitive](): number {
			return this.#id;
		}
	}

	return {
		setTimeout: (fn, ms = 1, ...args) => new Handle(fn, Number(ms), args, false, false),
		setInterval: (fn, ms = 1, ...args) => new Handle(fn, Number(ms), args, true, false),
		setImmediate: (fn, ...args) => new Handle(fn, 1, args, false, true),
		clear(t) {
			const h = typeof t === "number" || typeof t === "string" ? live.get(Number(t)) : t;
			if (h instanceof Handle) h.close();
		},
		nextTick(fn, ...args) {
			if (typeof fn !== "function") throw Object.assign(new TypeError('The "callback" argument must be of type function.'), { code: "ERR_INVALID_ARG_TYPE" });
			if (ticks.push([fn, args]) === 1) native.queueMicrotask(drain);
		},
		portRef(on) {
			port = on;
			check();
		},
		onIdle(fn) {
			idle = fn;
		},
	};
}
