// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The order of things when the platform's native code (HTTP/2, over
// netbinding.ts nativeStream()) calls the program back. In Node the event
// loop calls it with what a socket read, so each of its callbacks is
// followed by what that queued with nextTick, before the next frame of the
// same input. Here JavaScript hands the input over, and Node leaves the
// queue to it: nativeCallback() runs it then.

import type { NodeLib } from "./nodelib.ts";

/** Native code runs because something came from the guest: in Node the event loop would have called it. */
let fromLoop = false;

/** `call` calls native code as the event loop does. */
export function asFromLoop<A extends unknown[]>(call: (...args: A) => void): (...args: A) => void {
	return (...args) => {
		const was = fromLoop;
		fromLoop = true;
		try {
			call(...args);
		} finally {
			fromLoop = was;
		}
	};
}

/** A callback for native code. */
export function nativeCallback(lib: NodeLib, callback: Function): Function {
	const { runNextTicks } = (lib.require("internal/process/task_queues") as any).setupTaskQueue();
	const { triggerUncaughtException } = lib.internalBinding("errors") as any;
	return function (this: unknown, ...args: unknown[]) {
		if (!fromLoop) return Reflect.apply(callback, this, args);
		fromLoop = false;
		let result: unknown;
		let run = () => { result = Reflect.apply(callback, this, args); };
		// What is thrown is an uncaught exception, not for the native code to see; the rest is still run.
		for (let done = false; !done;) {
			try {
				run();
				run = runNextTicks;
				run();
				done = true;
			} catch (e) {
				run = runNextTicks;
				triggerUncaughtException(e, false);
			}
		}
		fromLoop = true;
		return result;
	};
}
