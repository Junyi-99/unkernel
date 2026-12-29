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
// - Those of the language that V8 calls complete (HELD) are the whole
//   process's. They are set before the program's worker starts, as they count
//   when its globals are made, and taken back when the last program with them
//   ends; until then the programs that run at the same time are parsed with
//   them too, which matters to those only that use what the flag allows.
// - Others are taken and have no effect: what V8 calls unfinished or for
//   tests (--harmony-temporal, --js-*, --allow-natives-syntax), whose bugs
//   would be open to a program in the host's process; what cannot change once
//   there is an isolate (--minor-ms, --jitless); what would end the process
//   (--harmony-struct) or read the host's files (--harmony-shadow-realm).

import type { ProgramOptions } from "./options.ts";

/**
 * What V8 calls completed, and does not have on yet. (Its help says "in progress / experimental" of others: Temporal,
 * decorators, structs. Bugs in those are no security bugs to V8, and the process is the host's.)
 */
const HELD = new Set(["--harmony", "--js-staging", "--harmony-remove-intl-locale-info-getters"]);

const NO_FRAME = "--no-async-context-frame";

/** Options of Node's that modules of the platform's own lib/ ask for (crypto, buffer, promises), and that make globals. */
const LIBS = ["--pending-deprecation", "--unhandled-rejections", "--experimental-websocket", "--experimental-global-navigator"];
/**
 * What a session of the engine's inspector has beside V8's own, where the host allows it (node.ts). Not
 * --experimental-storage-inspection: Node's C++ for it throws without a file of the host's for localStorage, which ends
 * the host's process.
 */
const SESSIONS = ["--experimental-network-inspection", "--experimental-inspector-network-resource"];

/** Those a worker gets, as they are written: no others, which could undo what confines it (node.ts). */
const ALLOWED = new Set([
	NO_FRAME, ...LIBS.flatMap((name) => [name, `--no-${name.slice(2)}`]), ...["strict", "warn", "none", "throw", "warn-with-error-codes"].map((mode) => `--unhandled-rejections=${mode}`),
]);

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
			if (value && HELD.has(name)) flags.push([on, off]);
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
	const execArgv = options.given("--async-context-frame") === false ? [NO_FRAME] : [];
	for (const name of [...LIBS, ...SESSIONS]) {
		const value = options.given(name);
		if (value !== undefined) execArgv.push(value === true ? name : value === false ? `--no-${name.slice(2)}` : `${name}=${value}`);
	}
	return flags.length || execArgv.length || Object.keys(limits).length ? { flags, execArgv, limits } : undefined;
}

/** What the host makes of a program's needs: the program can have sent them itself, and they decide what its worker may do. */
export function checkedNeeds(asked: any, heapLimit: number, inspect: boolean): EngineNeeds {
	const flags: EngineNeeds["flags"] = [], limits: EngineNeeds["limits"] = {};
	for (const name of HELD) if (Array.isArray(asked?.flags) && asked.flags.some((f: unknown) => Array.isArray(f) && f[0] === name)) flags.push([name, `--no-${name.slice(2)}`]);
	const limit = (name: keyof EngineNeeds["limits"], least: number) => {
		const n = asked?.limits?.[name];
		if (typeof n === "number" && n > 0 && n < 2 ** 31) limits[name] = Math.max(n, least);
	};
	limit("maxOldGenerationSizeMb", heapLimit);
	limit("maxYoungGenerationSizeMb", 3);
	limit("stackSizeMb", 1);
	return { flags, limits, execArgv: Array.isArray(asked?.execArgv) ? asked.execArgv.filter((o: unknown) => typeof o === "string" && (ALLOWED.has(o) || (inspect && SESSIONS.includes(o)))) : [] };
}
