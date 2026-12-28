// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// nodecompat for browsers: the `node` command, to give createKernel's
// commands or vm.addCommand. The page must be cross-origin isolated (the
// worker blocks on a SharedArrayBuffer for the synchronous calls).
//
// Most of a program's start is getting Node's lib/ ready, which is the same
// for each. So one worker is kept waiting with that done. It runs one program
// and ends with it, as any other: nothing of a program is left for the next.

import { createNodeCommand, type WorkerHandle } from "../host.ts";
import type { HostCommand } from "../../core/commands.ts";
import type { LibUrls } from "./worker-web.ts";

export { NPM_SETUP } from "../npm.ts";

export interface WebNodeOptions {
	/** The files bundle-lib.ts writes: lib.json, lib-more.json and kwtls.bin. */
	lib: { [file in keyof LibUrls]: string | URL };
	/** Keep a worker ready for the next program (default true): it starts sooner, for the memory of an idle one. */
	spare?: boolean;
}

interface Started {
	worker: Worker;
	/** Its script did not load, or threw before it had a program. */
	failed: boolean;
}

/** The waiting worker by lib/ URL: one for the page, however many kernels it starts. */
const spares = new Map<string, Started>();

function start(urls: LibUrls): Started {
	const worker = new Worker(new URL("./worker-web.ts", import.meta.url), { type: "module", name: "unkernel-node" });
	const s: Started = { worker, failed: false };
	worker.addEventListener("error", () => (s.failed = true));
	worker.postMessage({ t: "lib", urls });
	return s;
}

function take(urls: LibUrls): Worker {
	const s = spares.get(urls.lib);
	spares.delete(urls.lib);
	if (s && !s.failed) return s.worker;
	s?.worker.terminate();
	return start(urls).worker;
}

export function nodeCommand(options: WebNodeOptions): HostCommand {
	const href = (url: string | URL) => new URL(url, globalThis.location?.href).href;
	const urls: LibUrls = { lib: href(options.lib.lib), more: href(options.lib.more), tls: href(options.lib.tls) };
	const refill = () => {
		if (options.spare !== false && !spares.has(urls.lib)) spares.set(urls.lib, start(urls));
	};
	refill();
	return createNodeCommand({
		spawn(): WorkerHandle {
			const w = take(urls);
			refill();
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
