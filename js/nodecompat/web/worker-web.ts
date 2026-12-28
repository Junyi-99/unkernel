// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The worker for browsers: runtime.ts on platform.ts. The first message
// says where Node's lib/ is (bundle-lib.ts), and everything that does not
// depend on the program is made ready then: the worker may be waiting for one
// (index.ts). The next is the program's InitMessage (host.ts).

import { createWebPlatform, type LibBundle, type WebPlatform } from "./platform.ts";
import { run, type InitMessage } from "../runtime.ts";

/** The dedicated worker's global (the page's tsconfig has no webworker lib). */
const scope = globalThis as unknown as {
	postMessage(msg: unknown, transfer: Transferable[]): void;
	addEventListener(type: "message", fn: (e: MessageEvent) => void): void;
};

const listeners: ((m: any) => void)[] = [];
const post = scope.postMessage.bind(scope);

/** Where bundle-lib.ts's files are. */
export interface LibUrls {
	lib: string;
	more: string;
	tls: string;
}

let urls: LibUrls;
let ready: Promise<WebPlatform>;

// The platform takes it from the program's sight.
const { XMLHttpRequest } = globalThis;
/** For what a program needs in the middle of a require(). */
function fetchSync(url: string, type: "json" | "arraybuffer"): any {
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
		loadTls: () => new Uint8Array(fetchSync(urls.tls, "arraybuffer")),
		port: {
			post: (m, t) => post(m, t ?? []),
			onMessage: (cb) => void listeners.push(cb),
			ref: () => {},
		},
	});
}

async function start(init: InitMessage): Promise<void> {
	// What failed while nobody waited (the network was away) gets another try.
	const web = await ready.catch(prepare);
	web.begin();
	run(web.port, init, web.platform);
}

scope.addEventListener("message", (e) => {
	const m = e.data;
	if (m.t === "lib") {
		urls = m.urls;
		ready = prepare();
		ready.catch(() => {}); // start() tells
	} else if (m.t === "init") {
		start(m).catch((err) => {
			post({ t: "out", fd: 2, data: new TextEncoder().encode(`nodecompat: ${err?.stack ?? err}\n`) }, []);
			post({ t: "exit", code: 70 }, []);
		});
	} else for (const cb of listeners) cb(m);
});
