// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// What Node's AsyncWrap (C++) is to async_hooks, for the objects made here
// that call the program back: message ports (messaging.ts), threads (threads.ts).

export class AsyncWrap {
	#hooks: any;
	#trigger: number;
	#object: object;
	readonly id: number;
	/** `object`: what the program sees, of a type of async_wrap's Providers. */
	constructor(require: (id: string) => any, object: object, type: string) {
		this.#hooks = require("internal/async_hooks");
		this.#object = object;
		this.id = this.#hooks.newAsyncId();
		this.#trigger = this.#hooks.getDefaultTriggerAsyncId();
		if (this.#hooks.initHooksExist()) this.#hooks.emitInit(this.id, type, this.#trigger, object);
	}
	/** Runs `f` as a callback of it. */
	call(f: () => void): void {
		this.#hooks.emitBefore(this.id, this.#trigger, this.#object);
		try {
			f();
		} finally {
			// (After an uncaught exception there is nothing left of the stack.)
			if (this.#hooks.hasAsyncIdStack()) this.#hooks.emitAfter(this.id);
		}
	}
	destroy(): void {
		if (this.#hooks.destroyHooksExist()) this.#hooks.emitDestroy(this.id);
	}
}
