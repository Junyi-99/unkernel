// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The event loop of a program in a browser's worker. Timers, immediates and
// nextTick are Node's own (lib/internal/timers, internal/process/task_queues);
// here is what they get from C++ and libuv, internalBinding 'timers' and
// 'task_queue', and knowing when nothing is left to wait for, so that the
// process ends. Counted are the ref'd timers and immediates, what the native
// bindings have in work, and the port (the runtime's hold() on what it waits
// for from the guest). A promise of the browser's own (WebCrypto, say) is not
// seen.
//
// Every callback comes through enter(), which runs the ticks after it, as
// C++ does (InternalCallbackScope). What JavaScript cannot do is run the
// microtasks: they come when the browser's turn ends. So one turn runs one
// timer or immediate, where Node runs all that are due with the microtasks
// between them, and a tick asked for in a microtask runs in the next turn,
// after all microtasks as in Node.

export interface Loop {
	/** internalBinding(name) for lib/. */
	bindings: Record<"timers" | "task_queue" | "signal_wrap" | "performance", object>;
	/** Run it as a callback of the event loop. */
	enter(fn: () => void): void;
	/** enter() in a later turn, which the program waits for if `ref`. */
	later(fn: () => void, ref: boolean, turns?: number): void;
	/** enter() after some milliseconds and then every `repeat`, until what this returns is called; the program does not wait for it. */
	timer(fn: () => void, after: number, repeat: number): () => void;
	/** So many more (or fewer) things that the program waits for. */
	hold(n: number): void;
	/** A promise was rejected without a handler, or got one after it was told of. */
	rejected(handled: boolean, promise: Promise<unknown>, reason: unknown): void;
	/** The port waits for an answer, or no longer does. */
	portRef(on: boolean): void;
	/** There is something to wait for. */
	busy(): boolean;
	/** Called each time there is nothing left to wait for. */
	onIdle(fn: () => void): void;
	/** The program starts now: its idle time counts from here. */
	start(): void;
	/** How many timers and immediates keep the program running. */
	waiting(): { Timeout: number; Immediate: number };
}

const kHasTickScheduled = 0, kHasRejectionToWarn = 1;
const kCount = 0, kRefCount = 1, kHasOutstanding = 2;

/** lib/internal/timers, for step(): where Node's runs microtasks, its functions stop. */
export const steppedTimers = (source: string): string => {
	const out = source
		.replace("function processImmediate(", "function* processImmediate(")
		.replace("function processTimers(", "function* processTimers(")
		.replace("function listOnTimeout(", "function* listOnTimeout(")
		.replace("listOnTimeout(list, now);", "yield* listOnTimeout(list, now);")
		.replaceAll(/^(\s+)runNextTicks\(\);$/gm, "$1yield;");
	if (out.match(/function\* /g)?.length !== 3 || out.match(/^\s+yield;$/gm)?.length !== 3 || !out.includes("yield* listOnTimeout")) throw new Error("nodecompat: internal/timers is not as expected");
	return out;
};

/** @param report what a callback threw: the process's uncaughtException. */
export function createLoop(report: (e: unknown) => void): Loop {
	// The worker's own, taken before the globals are replaced with Node's.
	const native = { setTimeout: globalThis.setTimeout.bind(globalThis), clearTimeout: globalThis.clearTimeout.bind(globalThis) };
	let port = false, inWork = 0, depth = 0;
	let idle: (() => void) | undefined;

	// A message to ourselves: a turn of the loop without setTimeout's 4 ms.
	const channel = new MessageChannel();
	const turns: (() => void)[] = [];
	let first = 0;
	channel.port1.onmessage = () => {
		const f = turns[first]!;
		turns[first++] = undefined!;
		if (first === turns.length) turns.length = first = 0;
		f();
	};
	const turn = (fn: () => void) => {
		turns.push(fn);
		channel.port2.postMessage(0);
	};

	// -- ticks
	let tick: (() => void) | undefined;
	let onReject: ((type: number, promise: Promise<unknown>, reason: unknown) => void) | undefined;
	const info = { ticks: 0, rejections: 0 };
	let turning = false;
	const tickInfo = Object.defineProperties({}, {
		[kHasTickScheduled]: {
			get: () => info.ticks,
			set(v: number) {
				info.ticks = v;
				if (!v || depth || turning) return;
				turning = true;
				turn(() => {
					turning = false;
					enter(() => {});
				});
			},
		},
		[kHasRejectionToWarn]: { get: () => info.rejections, set: (v: number) => (info.rejections = v) },
	});
	const guarded = (fn: () => void): void => {
		try {
			fn();
		} catch (e) {
			report(e);
		}
	};
	const ticks = () => {
		while (tick && (info.ticks || info.rejections)) guarded(tick);
	};
	/** Since when no callback ran, and how long none did before. */
	let left = 0, idleTime = 0;
	function enter(fn: () => void): void {
		if (depth) return fn();
		depth++;
		if (left) idleTime += clock.now() - left;
		try {
			ticks(); // of the microtasks before
			guarded(fn);
			ticks();
		} finally {
			depth--;
			left = clock.now();
		}
		if (immediateInfo[kCount] && busy()) runImmediates();
		check();
	}

	// -- timers
	const clock = globalThis.performance, started = clock.now();
	const now = () => Math.trunc(clock.now() - started);
	const immediateInfo = new Uint32Array(3), timeoutInfo = new Int32Array(1);
	let processImmediate: () => Generator<void, void>, processTimers: (now: number) => Generator<void, number>;
	/** Those due, of which a turn runs one. */
	let due: Generator<void, number> | undefined;
	let timerRef = false, armed = 0, handle: unknown;
	const never = new Int32Array(new SharedArrayBuffer(4));
	function schedule(ms: number): void {
		const mine = ++armed;
		native.clearTimeout(handle as number);
		const fire = () => {
			if (mine === armed) runTimers();
		};
		// A browser holds nested timers back to 4 ms, where Node's shortest is 1: those wait on shared memory instead.
		const short = ms < 4 ? (Atomics as any).waitAsync?.(never, 0, 0, Math.max(ms, 1)) : undefined;
		if (short?.async) short.value.then(fire);
		else handle = native.setTimeout(fire, ms);
	}
	/** A step of `g`, whether it was the last, and what it gives then, to `end` before the ticks; undefined where a callback threw, which ends it. */
	function step<T>(g: Generator<void, T>, end?: (value: T) => void): boolean | undefined {
		let done: boolean | undefined;
		enter(() => {
			const r = g.next();
			done = !!r.done;
			if (r.done) end?.(r.value);
		});
		return done;
	}
	function runTimers(): void {
		if (due) return;
		due = processTimers(now());
		const next = () => {
			const done = step(due!, (value) => {
				due = undefined;
				// 0: there are none; negative: none that the program waits for.
				if (value) schedule(Math.max(Math.abs(value) - now(), 1));
				timerRef = value > 0;
			});
			if (done === false) return turn(next);
			if (done) return check();
			due = undefined;
			turn(runTimers); // the others that are due
		};
		next();
	}
	/** The immediates are asked to run, or do. */
	let immediates = false;
	function runImmediates(): void {
		if (immediates) return;
		immediates = true;
		turn(() => {
			// Those that are not ref'd do not run on their own: only while the program goes on (enter()).
			if (!immediateInfo[kHasOutstanding] && !busy()) return void (immediates = false);
			const g = processImmediate();
			const next = () => {
				if (step(g) === false) return turn(next);
				immediates = false;
				if (immediateInfo[kCount] || immediateInfo[kHasOutstanding]) runImmediates();
				check();
			};
			next();
		});
	}

	/** How many times the loop went round, for the sockets (netbinding.ts), which wait for that to let the immediates run: those of the callback that asks are over two turns later. */
	let loops = 0, counting = false;
	const metrics = new Float64Array(3), bigMetrics = new BigInt64Array(3);
	function measure(): void {
		metrics[0] = loops;
		bigMetrics[0] = BigInt(loops);
		if (counting) return;
		counting = true;
		turn(() => turn(() => {
			counting = false;
			loops++;
		}));
	}

	// -- the end
	let checking = false;
	const busy = () => port || inWork > 0 || info.ticks > 0 || timerRef || (due && timeoutInfo[0]! > 0) || immediateInfo[kRefCount]! > 0;
	// Two turns apart, so that promises' reactions and what they post have run.
	function check(): void {
		if (checking || !idle || busy()) return;
		checking = true;
		turn(() => turn(() => {
			checking = false;
			if (!busy()) enter(idle!);
		}));
	}

	function later(fn: () => void, ref: boolean, turns = 1): void {
		if (ref) inWork++;
		const run = () => {
			if (--turns) return turn(run);
			if (ref) inWork--;
			enter(fn);
		};
		turn(run);
	}

	return {
		bindings: {
			performance: { uvMetricsInfo: measure, uvMetricsBuffer: metrics, uvMetricsBigIntBuffer: bigMetrics, loopIdleTime: () => idleTime },
			// Signals are the guest's (processbinding.ts). This one is only closed, for a callback after all of setImmediate()'s.
			signal_wrap: { Signal: class { close(cb: () => void) { later(cb, true, 2); } } },
			timers: {
				immediateInfo, timeoutInfo,
				setupTimers(immediate: typeof processImmediate, timers: typeof processTimers) {
					processImmediate = immediate;
					processTimers = timers;
				},
				getLibuvNow: now,
				scheduleTimer: (ms: number) => { if (!due) schedule(ms); },
				toggleTimerRef(on: boolean) {
					timerRef = on;
					check();
				},
				toggleImmediateRef(on: boolean) {
					if (on) runImmediates();
					else check();
				},
			},
			task_queue: {
				tickInfo,
				setTickCallback: (f: () => void) => (tick = f),
				runMicrotasks() {},
				enqueueMicrotask: globalThis.queueMicrotask.bind(globalThis),
				setPromiseRejectCallback: (f: typeof onReject) => (onReject = f),
				promiseRejectEvents: { kPromiseRejectWithNoHandler: 0, kPromiseHandlerAddedAfterReject: 1, kPromiseResolveAfterResolved: 2, kPromiseRejectAfterResolved: 3 },
			},
		},
		enter,
		later,
		hold(n) {
			inWork += n;
			check();
		},
		timer(fn, after, repeat) {
			let id = native.setTimeout(function run() {
				if (repeat) id = native.setTimeout(run, repeat);
				enter(fn);
			}, after);
			return () => native.clearTimeout(id);
		},
		rejected: (handled, promise, reason) => enter(() => onReject?.(handled ? 1 : 0, promise, reason)),
		portRef(on) {
			port = on;
			check();
		},
		busy: () => !!busy(),
		onIdle(fn) {
			idle = fn;
		},
		start() {
			idleTime = left = 0;
		},
		waiting: () => ({ Timeout: timeoutInfo[0]!, Immediate: immediateInfo[kRefCount]! }),
	};
}
