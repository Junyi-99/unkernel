// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// nodecompat for browsers: the `node` command, to give createKernel's
// commands or vm.addCommand. The page must be cross-origin isolated (the
// worker blocks on a SharedArrayBuffer for the synchronous calls).

import { createNodeCommand, type WorkerHandle } from "../host.ts";
import type { HostCommand } from "../../core/commands.ts";

export { NPM_SETUP } from "../npm.ts";

export interface WebNodeOptions {
	/** Node's lib/ sources, as bundle-lib.ts writes them. */
	libUrl: string | URL;
}

export function nodeCommand(options: WebNodeOptions): HostCommand {
	const libUrl = new URL(options.libUrl, globalThis.location?.href).href;
	return createNodeCommand({
		spawn(): WorkerHandle {
			const w = new Worker(new URL("./worker-web.ts", import.meta.url), { type: "module", name: "unkernel-node" });
			w.postMessage({ t: "lib", url: libUrl });
			let ended: ((code: number | undefined) => void) | undefined;
			return {
				post: (m, t) => w.postMessage(m, (t ?? []) as Transferable[]),
				onMessage: (cb) => w.addEventListener("message", (e) => {
					cb(e.data);
					// A dedicated worker does not tell that it ended: the runtime's "exit" is the end of it.
					if (e.data?.t === "exit") ended?.(e.data.code);
				}),
				onExit: (cb) => (ended = cb),
				onError: (cb) => w.addEventListener("error", (e) => cb(new Error(e.message || "the node worker failed to start"))),
				terminate: () => w.terminate(),
			};
		},
	});
}
