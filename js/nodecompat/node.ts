// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// nodecompat for Node hosts (the CLI and the SDK in Node): the `node`
// command, to pass to createKernel({ commands: { node: nodeCommand() } }).

import { Worker } from "node:worker_threads";
import { createNodeCommand, type WorkerHandle } from "./host.ts";
import { serveWorkers } from "./workers-host.ts";
import type { HostCommand } from "../core/commands.ts";

const entry = new URL("./worker-node.ts", import.meta.url);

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

function start(): Started {
	// --expose-internals: for Node's own lib/ on the guest's network (nodelib.ts); the program's own
	// requires do not see it, they are resolved by the runtime. The program's workers inherit it.
	// The platform's streams check this option themselves, whatever the program's are (options.ts).
	const iter = "--experimental-stream-iter";
	const worker = new Worker(entry, { stdout: false, stderr: false, execArgv: ["--expose-internals", ...process.allowedNodeEnvironmentFlags.has(iter) ? [iter] : []] });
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

export function nodeCommand(options: NodeOptions = {}): HostCommand {
	const refill = () => {
		if (options.spare === false || spare) return;
		spare = start();
		// It does not keep the process running.
		spare.worker.unref();
	};
	refill();
	return createNodeCommand({
		spawn(): WorkerHandle {
			const w = take();
			refill();
			// serveWorkers: what the program's own worker_threads need from the host (workers-host.ts).
			return serveWorkers({
				post: (m, t) => w.postMessage(m, t as any),
				onMessage: (cb) => w.on("message", cb),
				onExit: (cb) => w.on("exit", cb),
				onError: (cb) => w.on("error", cb),
				terminate: () => void w.terminate(),
			});
		},
	});
}
