// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// nodecompat for browsers: the `node` command, to give createKernel's
// commands or vm.addCommand. The page must be cross-origin isolated (the
// worker blocks on a SharedArrayBuffer for the synchronous calls).
//
// Most of a program's start is getting Node's lib/ ready, which is the same
// for each. So one worker is kept waiting with that done. It runs one program
// and ends with it, as any other: nothing of a program is left for the next.

import { createNodeCommand, type NodeCommandOptions, type WorkerHandle } from "../host.ts";
import type { HostCommand } from "../../core/commands.ts";
import { serveWorkers } from "../workers-host.ts";
import type { NewThread, StopThread, ThreadExit } from "./threads.ts";
import type { LibUrls } from "./worker-web.ts";

export { NPM_SETUP } from "../npm.ts";

export interface WebNodeOptions {
	/** The files bundle-lib.ts writes: lib.json, lib-more.json, amaro.js, kwtls.bin and node.wasm. */
	lib: { [file in keyof LibUrls]: string | URL };
	/** Keep a worker ready for the next program (default true): it starts sooner, for the memory of an idle one. */
	spare?: boolean;
	/** Programs that may share memory with the guest, for faster synchronous file system calls; none without. **Read NodeCommandOptions.direct (host.ts) first.** */
	direct?: NodeCommandOptions["direct"];
}

interface Started {
	worker: Worker;
	/** Its script did not load, or threw before it had a program. */
	failed: boolean;
}

/** The waiting worker by lib/ URL: one for the page, however many kernels it starts. */
const spares = new Map<string, Started>();

/** node.wasm by its URL, once a worker has compiled it. */
const natives = new Map<string, WebAssembly.Module>();

function start(urls: LibUrls): Started {
	const worker = new Worker(new URL("./worker-web.ts", import.meta.url), { type: "module", name: "unkernel-node" });
	const s: Started = { worker, failed: false };
	worker.addEventListener("error", () => (s.failed = true));
	const native = natives.get(urls.native);
	if (native) worker.postMessage({ t: "native", module: native });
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

/**
 * What a worker asks of the page beside the host's: threads (threads.ts).
 * Returns what ends it, with those that it started. `program`: the workers of the program, and what is to be done when a thread is over.
 */
function follow(w: Worker, urls: LibUrls, refill: () => void, program: { workers: Set<Worker>; gone(thread: number): void }, other: (m: any) => void): () => void {
	const threads = new Map<number, () => void>();
	program.workers.add(w);
	const open = ({ id, start: message }: NewThread) => {
		const child = take(urls);
		refill();
		const over = (code: number, error?: string) => {
			if (!threads.delete(id)) return;
			end();
			// (What it asked for last is on its way here by another port.)
			setTimeout(() => program.gone(message.threadId), 0);
			w.postMessage({ t: "wk-exit", id, code, error } satisfies ThreadExit);
		};
		const end = follow(child, urls, refill, program, (m) => m.t === "exit" && over(m.code, m.error));
		threads.set(id, () => over(1));
		child.addEventListener("error", (e) => over(1, e.message || "the thread failed to start"));
		child.postMessage(message, [message.port]);
	};
	w.addEventListener("message", ({ data: m }) => {
		if (m.t === "wk-new") open(m);
		else if (m.t === "wk-stop") threads.get((m as StopThread).id)?.();
		else if (m.t === "native") {
			natives.set(urls.native, m.module);
			spares.get(urls.lib)?.worker.postMessage(m);
		} else other(m);
	});
	return () => {
		program.workers.delete(w);
		for (const stop of [...threads.values()]) stop();
		w.terminate();
	};
}

export function nodeCommand(options: WebNodeOptions): HostCommand {
	const href = (url: string | URL) => new URL(url, globalThis.location?.href).href;
	const urls: LibUrls = { lib: href(options.lib.lib), more: href(options.lib.more), types: href(options.lib.types), tls: href(options.lib.tls), native: href(options.lib.native) };
	const refill = () => {
		if (options.spare !== false && !spares.has(urls.lib)) spares.set(urls.lib, start(urls));
	};
	refill();
	return createNodeCommand({
		direct: options.direct,
		spawn(): WorkerHandle {
			const w = take(urls);
			refill();
			const workers = new Set<Worker>();
			let ended: ((code: number | undefined) => void) | undefined;
			let tell: ((m: any) => void) | undefined;
			const end = follow(w, urls, refill, {
				workers,
				gone(thread) {
					served.over(thread);
					for (const other of workers) other.postMessage({ t: "wk-gone", thread });
				},
			}, (m) => {
				tell?.(m);
				// A dedicated worker does not tell that it ended: the runtime's "exit" is the end of it.
				if (m.t === "exit") ended?.(m.code);
			});
			const served = serveWorkers({
				post: (m, t) => w.postMessage(m, (t ?? []) as Transferable[]),
				onMessage: (cb) => (tell = cb),
				onExit: (cb) => (ended = cb),
				onError: (cb) => w.addEventListener("error", (e) => cb(new Error(e.message || "the node worker failed to start"))),
				terminate: end,
			});
			return served;
		},
	});
}
