// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// nodecompat for Node hosts (the CLI and the SDK in Node): the `node`
// command, to pass to createKernel({ commands: { node: nodeCommand() } }).

import { Worker } from "node:worker_threads";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { getHeapStatistics, setFlagsFromString } from "node:v8";
import { checkedNeeds, type EngineNeeds } from "./flags.ts";
import { createNodeCommand, type WorkerHandle } from "./host.ts";
import { inspectWorker } from "./inspect-node.ts";
import { serveWorkers } from "./workers-host.ts";
import type { HostCommand } from "../core/commands.ts";

const entry = fileURLToPath(new URL("./worker-node.ts", import.meta.url));
/**
 * Whether programs have the inspector: by the host's environment, which no guest reaches. Not by default: with it a
 * program reads the variables of the runtime's functions in its thread, and gets at the host by what they hold.
 */
const INSPECT = process.env.NODECOMPAT_INSPECTOR === "1";
/**
 * The worker of a program is confined (disarm.ts): Node's permission model lets it read the runtime's files, which it
 * does when it starts, and start threads, which inherit this. --require loads the runtime.
 */
const CONFINED = [...INSPECT ? ["--allow-inspector", "--disable-warning=PERM0004"] : [], "--permission", `--allow-fs-read=${fileURLToPath(new URL("..", import.meta.url))}`, "--allow-worker", "--disable-warning=PERM0006", "--require", entry];

export interface NodeOptions {
	/** Keep a worker ready for the next program (default true): it starts sooner, for the memory of an idle one. */
	spare?: boolean;
}

interface Started {
	worker: Worker;
	/** It ended, or threw, before it had a program. */
	failed: boolean;
}

/** The waiting worker, as in web/index.ts: it runs one program and ends with it. One for all kernels. */
let spare: Started | undefined;

/** V8 flags that running programs have set (flags.ts), by how many. */
const held = new Map<string, number>();
function hold(flags: EngineNeeds["flags"]): () => void {
	for (const [set] of flags) {
		if (!held.get(set)) setFlagsFromString(set);
		held.set(set, (held.get(set) ?? 0) + 1);
	}
	return () => {
		for (const [set, unset] of flags.splice(0)) {
			const n = held.get(set)! - 1;
			if (n) held.set(set, n);
			else {
				held.delete(set);
				setFlagsFromString(unset);
			}
		}
	};
}

/**
 * Threads that have a limit of memory of their own. V8 ends the whole process, not the thread, if the limit is reached
 * while it marks in steps between two callbacks. So it does all of that at once while there is such a thread, which
 * makes the pauses of the others longer.
 */
let limited = 0;
function holdLimited(): () => void {
	if (!limited++) setFlagsFromString("--no-incremental-marking");
	return () => {
		if (!--limited) setFlagsFromString("--incremental-marking");
	};
}

/** A worker for one program. (test/nodecompat/host/requests.cjs uses this too.) */
export function start(needs?: EngineNeeds): Started {
	// --expose-internals: for Node's own lib/ on the guest's network (nodelib.ts); the program's own
	// requires do not see it, they are resolved by the runtime. The program's workers inherit it.
	// The platform's streams check this option themselves, whatever the program's are (options.ts).
	const iter = "--experimental-stream-iter";
	const worker = new Worker("", { eval: true, env: {}, stdout: true, stderr: true, execArgv: ["--expose-internals", ...CONFINED, ...needs?.execArgv ?? [], ...process.allowedNodeEnvironmentFlags.has(iter) ? [iter] : []], resourceLimits: needs?.limits });
	const s: Started = { worker, failed: false };
	worker.on("error", () => (s.failed = true));
	worker.on("exit", () => (s.failed = true));
	return s;
}

function take(): Worker {
	const s = spare && !spare.failed ? spare : start();
	spare = undefined;
	s.worker.ref();
	return s.worker;
}

let v8Help: Promise<string> | undefined;
/** Whether V8 has an option, which only its own help tells; true if that cannot be had. */
async function isEngineOption(name: string): Promise<boolean> {
	const help = await (v8Help ??= new Promise((resolve) => execFile(process.execPath, ["--v8-options"], { env: {}, maxBuffer: 1 << 24 }, (e, out) => resolve(e ? "" : out))));
	return !help.includes("\n  --expose-gc ") || help.includes(`\n  ${name} `) || (name.startsWith("--no") && help.includes(`\n  --${name.slice(4)} `));
}

export function nodeCommand(options: NodeOptions = {}): HostCommand {
	const refill = () => {
		// Not one that would have the flags of a program that runs.
		if (options.spare === false || spare || held.size) return;
		spare = start();
		// It does not keep the process running.
		spare.worker.unref();
	};
	refill();
	return createNodeCommand({
		isEngineOption,
		spawn(asked): WorkerHandle {
			const needs = asked && checkedNeeds(asked, getHeapStatistics().heap_size_limit / 2 ** 20, INSPECT);
			const release = needs && hold(needs.flags);
			let w: Worker;
			try {
				w = needs ? start(needs).worker : take();
			} catch (e) {
				release?.();
				throw e;
			}
			if (release) {
				w.once("exit", () => {
					release();
					refill();
				});
			}
			refill();
			// What the program writes comes in messages (host.ts). These streams are the platform's own, which nothing should
			// write to: the program could, but not to the host's.
			w.stdout.resume();
			w.stderr.resume();
			// serveWorkers: what the program's own worker_threads need from the host (workers-host.ts).
			return serveWorkers({
				post: (m, t) => w.postMessage(m, t as any),
				onMessage: (cb) => w.on("message", cb),
				onExit: (cb) => w.on("exit", cb),
				onError: (cb) => w.on("error", cb),
				terminate: () => void w.terminate(),
				inspect: INSPECT ? inspectWorker(() => w.threadId) : undefined,
			}, holdLimited);
		},
	});
}
