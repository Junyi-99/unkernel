// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The worker for browsers: runtime.ts on platform.ts. The first message
// says where Node's lib/ is (bundle-lib.ts), and everything that does not
// depend on the program is made ready then: the worker may be waiting for one
// (index.ts). The next is the program's InitMessage (host.ts).

import { createWebPlatform, type LibBundle, type WebPlatform } from "./platform.ts";
import { run, type InitMessage } from "../runtime.ts";
import type { ThreadStart } from "./threads.ts";

/** The dedicated worker's global (the page's tsconfig has no webworker lib). */
const scope = globalThis as unknown as {
	postMessage(msg: unknown, transfer: Transferable[]): void;
	addEventListener(type: "message", fn: (e: MessageEvent) => void): void;
};

const listeners: ((m: any) => void)[] = [];
const send = scope.postMessage.bind(scope);
const post: typeof send = (msg, transfer) => {
	try {
		send(msg, transfer);
	} catch (e) {
		// The stack is full, which the browser says with its own words before the engine's.
		throw e instanceof RangeError ? new RangeError("Maximum call stack size exceeded") : e;
	}
};

/** Where bundle-lib.ts's files are. */
export interface LibUrls {
	lib: string;
	more: string;
	types: string;
	tls: string;
	native: string;
}

/** node.wasm, from the worker that was first to need it. */
let native: WebAssembly.Module | undefined;
let urls: LibUrls;
let ready: Promise<WebPlatform>;

// The platform takes it from the program's sight.
const { XMLHttpRequest, MessageChannel: Channel } = globalThis;
/** There is no program yet. */
let waiting = true;
/** For what a program needs in the middle of a require(). */
function fetchSync(url: string, type: "json" | "arraybuffer" | "text"): any {
	const r = new XMLHttpRequest();
	r.open("GET", url, false);
	r.responseType = type;
	r.send();
	if (r.status !== 200) throw new Error(`${url}: HTTP ${r.status}`);
	return r.response;
}

async function prepare(): Promise<WebPlatform> {
	const r = await fetch(urls.lib);
	if (!r.ok) throw new Error(`${urls.lib}: HTTP ${r.status}`);
	return createWebPlatform({
		...((await r.json()) as LibBundle),
		loadMore: () => fetchSync(urls.more, "json"),
		loadTypes: () => fetchSync(urls.types, "text"),
		loadTls: () => new Uint8Array(fetchSync(urls.tls, "arraybuffer")),
		loadNative() {
			if (!native) post({ t: "native", module: (native = new WebAssembly.Module(fetchSync(urls.native, "arraybuffer"))) }, []); // for the next worker
			return native;
		},
		port: {
			post: (m, t) => post(m, t ?? []),
			onMessage: (cb) => void listeners.push(cb),
			ref: () => {},
		},
	});
}

async function start(init: InitMessage | ThreadStart): Promise<void> {
	// What failed while nobody waited (the network was away) gets another try.
	const web = await ready.catch(prepare);
	if (init.t === "thread") web.beginThread(init, (port, own) => run(port, own, web.platform));
	else web.begin(() => run(web.port, init, web.platform));
}

/** While it waits for its program; one that comes meanwhile does not wait for all of it. */
async function goAhead(): Promise<void> {
	const { ahead } = await ready;
	const step = () => {
		if (waiting) ahead.shift()?.();
		if (waiting && ahead.length) later.port2.postMessage(0);
	};
	const later = new Channel();
	later.port1.onmessage = step;
	step();
}

scope.addEventListener("message", (e) => {
	const m = e.data;
	if (m.t === "lib") {
		urls = m.urls;
		ready = prepare();
		goAhead().catch(() => {}); // start() tells
	} else if (m.t === "native") native ??= m.module;
	else if (m.t === "wk-exit") ready.then((web) => web.threadExited(m));
	else if (m.t === "wk-gone") ready.then((web) => web.threadGone(m.thread));
	else if (m.t === "init" || m.t === "thread") {
		waiting = false;
		start(m).catch((err) => {
			const why = `nodecompat: ${err?.stack ?? err}`;
			if (m.t === "init") post({ t: "out", fd: 2, data: new TextEncoder().encode(`${why}\n`) }, []);
			post({ t: "exit", code: 70, error: why }, []);
		});
	} else listeners.forEach((cb) => cb(m)); // (also where the program has taken the iterator from arrays)
});
