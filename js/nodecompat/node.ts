// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// nodecompat for Node hosts (the CLI and the SDK in Node): the `node`
// command, to pass to createKernel({ commands: { node: nodeCommand() } }).

import { Worker } from "node:worker_threads";
import { createNodeCommand, type WorkerHandle } from "./host.ts";
import { serveWorkers } from "./workers-host.ts";
import type { HostCommand } from "../core/commands.ts";

const entry = new URL("./worker-node.ts", import.meta.url);

export function nodeCommand(): HostCommand {
	return createNodeCommand({
		spawn(): WorkerHandle {
			// --expose-internals: for Node's own lib/ on the guest's network (nodelib.ts); the program's own
			// requires do not see it, they are resolved by the runtime. The program's workers inherit it.
			const w = new Worker(entry, { stdout: false, stderr: false, execArgv: ["--expose-internals"] });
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
