// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The worker for browsers: runtime.ts on platform.ts. The first message
// says where Node's lib/ is (bundle-lib.ts), the next is the program's
// InitMessage (host.ts).

import { createWebPlatform } from "./platform.ts";
import { run, type InitMessage } from "../runtime.ts";

/** The dedicated worker's global (the page's tsconfig has no webworker lib). */
const scope = globalThis as unknown as {
	postMessage(msg: unknown, transfer: Transferable[]): void;
	addEventListener(type: "message", fn: (e: MessageEvent) => void): void;
};

const listeners: ((m: any) => void)[] = [];
let lib: Promise<{ version: string; versions: Record<string, string>; sources: Record<string, string>; kwtls?: string }> | undefined;
const post = scope.postMessage.bind(scope);

async function start(init: InitMessage): Promise<void> {
	const bundle = await lib!;
	const { platform, port } = createWebPlatform({
		...bundle,
		port: {
			post: (m, t) => post(m, t ?? []),
			onMessage: (cb) => void listeners.push(cb),
			ref: () => {},
		},
	});
	run(port, init, platform);
}

scope.addEventListener("message", (e) => {
	const m = e.data;
	if (m.t === "lib") {
		lib = fetch(m.url).then((r) => {
			if (!r.ok) throw new Error(`${m.url}: HTTP ${r.status}`);
			return r.json();
		});
	} else if (m.t === "init") {
		start(m).catch((err) => {
			post({ t: "out", fd: 2, data: new TextEncoder().encode(`nodecompat: ${err?.stack ?? err}\n`) }, []);
			post({ t: "exit", code: 70 }, []);
		});
	} else for (const cb of listeners) cb(m);
});
