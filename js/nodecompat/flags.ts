// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// V8's options on a program's command line. The program runs in a worker that
// was started before anybody knew them, in a process it shares with the
// kernel and other programs, so that they cannot be passed on as they are:
//
// - --expose-gc and --stack-trace-limit are done in the worker (runtime.ts).
// - Limits of memory and stack are a worker's own: the program gets another
//   worker, started with them, as for some options of Node's. A limit of memory below the usual one has no
//   effect: V8 may abort the whole process, the kernel, where it is reached.
// - Flags of the language (HELD) are the whole process's. They are set before
//   the program's worker starts, as they count when its globals are made, and
//   taken back when the last program with them ends; until then the programs
//   that run at the same time are parsed with them too, which matters to those
//   only that use what the flag allows.
// - Others are taken and have no effect. Most cannot change once there is an
//   isolate (--minor-ms, --jitless), or would crash the kernel with them.
//   --harmony-shadow-realm is one of them although it could be set: Node's
//   module loader inside a ShadowRealm reads the host's files, with nothing to
//   hook it. So is --harmony-struct: a worker started with it needs a heap
//   that is shared since the first isolate, and V8 ends the kernel's process.

import type { ProgramOptions } from "./options.ts";

const HELD = /^--(allow-natives-syntax|harmony(-(?!(shadow-realm|struct)$).+)?|js-.+)$/;

/** Options of Node's that modules of the platform's own lib/ ask for (crypto, buffer, promises), and that make globals. */
const LIBS = ["--pending-deprecation", "--unhandled-rejections", "--experimental-websocket", "--experimental-global-navigator"];

/** What a program needs of its worker from the start. */
export interface EngineNeeds {
	/** V8 flags, as they are set and taken back. */
	flags: Array<[set: string, unset: string]>;
	/** Options of the platform's Node: they decide how its own lib/ works. */
	execArgv: string[];
	limits: { maxOldGenerationSizeMb?: number; maxYoungGenerationSizeMb?: number; stackSizeMb?: number };
}

/** undefined: any worker will do. `heapLimit`: what the program may use anyway, in MB. */
export function engineNeeds(options: ProgramOptions, heapLimit: () => number): EngineNeeds | undefined {
	const flags: EngineNeeds["flags"] = [], limits: EngineNeeds["limits"] = {};
	for (const [name, value] of options.engine) {
		const n = Number(value);
		if (typeof value === "boolean") {
			const on = name, off = `--no-${name.slice(2)}`;
			if (HELD.test(name)) flags.push(value ? [on, off] : [off, on]);
		} else if (!(n > 0)) continue;
		else if (name === "--max-old-space-size") {
			if (n > heapLimit()) limits.maxOldGenerationSizeMb = n;
		}
		// The young generation is three semi-spaces.
		else if (name === "--max-semi-space-size") limits.maxYoungGenerationSizeMb = 3 * n;
		// In KB. A worker keeps some of its stack for itself (kStackBufferSize, 192 KB). With less than 1 MB Node may not
		// start, which ends the whole process (as in workers.ts).
		else if (name === "--stack-size") limits.stackSizeMb = Math.max((n + 192) / 1024, 1);
	}
	// Whether AsyncLocalStorage is on V8's frames or on async_hooks: read when lib/ is loaded.
	const execArgv = options.given("--async-context-frame") === false ? ["--no-async-context-frame"] : [];
	for (const name of LIBS) {
		const value = options.given(name);
		if (value !== undefined) execArgv.push(value === true ? name : value === false ? `--no-${name.slice(2)}` : `${name}=${value}`);
	}
	return flags.length || execArgv.length || Object.keys(limits).length ? { flags, execArgv, limits } : undefined;
}
