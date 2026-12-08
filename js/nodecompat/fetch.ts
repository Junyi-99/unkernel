// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The global `fetch` of a nodecompat program: the platform's own fetch
// would use the host's network, so this one builds the platform's Request
// and Response classes on nodecompat's http and https (the guest's
// network). What it leaves out against undici's: HTTP/2, a streamed request
// body (the body is read whole first), cache and credentials modes.

export interface FetchDeps {
	http: any;
	https: () => any;
	zlib: typeof import("node:zlib");
	Readable: typeof import("node:stream").Readable;
	/** The platform's fetch, for data: and blob: URLs (they touch no network). */
	hostFetch: typeof fetch;
}

const NULL_BODY = new Set([101, 204, 205, 304]);
const REDIRECT = new Set([301, 302, 303, 307, 308]);

export function createFetch(d: FetchDeps): typeof fetch {
	async function guestFetch(input: any, init?: any): Promise<Response> {
		const req = new Request(input, init);
		const url0 = new URL(req.url);
		if (url0.protocol === "data:" || url0.protocol === "blob:") return d.hostFetch(req);
		if (url0.protocol !== "http:" && url0.protocol !== "https:") throw Object.assign(new TypeError("fetch failed"), { cause: new Error(`unknown scheme ${url0.protocol}`) });
		const redirect = req.redirect;
		let method = req.method;
		let body: Uint8Array | null = req.body && method !== "GET" && method !== "HEAD" ? new Uint8Array(await req.arrayBuffer()) : null;
		let url = url0;
		const headers = new Headers(req.headers);
		if (!headers.has("accept")) headers.set("accept", "*/*");
		if (!headers.has("accept-language")) headers.set("accept-language", "*");
		if (!headers.has("sec-fetch-mode")) headers.set("sec-fetch-mode", "cors");
		if (!headers.has("user-agent")) headers.set("user-agent", "node");
		if (!headers.has("accept-encoding")) headers.set("accept-encoding", typeof d.zlib.createBrotliDecompress === "function" ? "gzip, deflate, br" : "gzip, deflate");
		let redirected = false;
		for (let hops = 0; ; hops++) {
			const mod = url.protocol === "https:" ? d.https() : d.http;
			const res = await new Promise<any>((resolve, reject) => {
				const h: Record<string, string> = {};
				headers.forEach((v, k) => (h[k] = v));
				if (body && !headers.has("content-length")) h["content-length"] = String(body.length);
				const r = mod.request(url, { method, headers: h, signal: req.signal });
				r.on("response", resolve);
				r.on("error", reject);
				if (body) r.write(body);
				r.end();
			}).catch((e: any) => {
				if (e?.name === "AbortError" || req.signal.aborted) throw req.signal.reason ?? e;
				throw Object.assign(new TypeError("fetch failed"), { cause: e });
			});
			const status: number = res.statusCode;
			const loc = res.headers.location;
			if (REDIRECT.has(status) && loc !== undefined) {
				res.resume();
				if (redirect === "error") throw Object.assign(new TypeError("fetch failed"), { cause: new Error("unexpected redirect") });
				if (redirect === "follow") {
					if (hops >= 20) throw Object.assign(new TypeError("fetch failed"), { cause: new Error("redirect count exceeded") });
					const next = new URL(String(loc), url);
					if (next.origin !== url.origin) {
						headers.delete("authorization");
						headers.delete("cookie");
						headers.delete("host");
					}
					if (status === 303 || ((status === 301 || status === 302) && method === "POST")) {
						if (method !== "GET" && method !== "HEAD") method = "GET";
						body = null;
						headers.delete("content-length");
						headers.delete("content-type");
					}
					url = next;
					redirected = true;
					continue;
				}
			}
			let stream: any = res;
			const enc = String(res.headers["content-encoding"] ?? "").toLowerCase().trim();
			if (method !== "HEAD" && !NULL_BODY.has(status)) {
				if (enc === "gzip" || enc === "x-gzip") stream = res.pipe(d.zlib.createGunzip({ flush: d.zlib.constants.Z_SYNC_FLUSH, finishFlush: d.zlib.constants.Z_SYNC_FLUSH }));
				else if (enc === "deflate") stream = res.pipe(d.zlib.createInflate());
				else if (enc === "br") stream = res.pipe(d.zlib.createBrotliDecompress());
			}
			const rh = new Headers();
			for (let i = 0; i < res.rawHeaders.length; i += 2) rh.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
			if (stream !== res) {
				rh.delete("content-encoding");
				rh.delete("content-length");
			}
			const hasBody = method !== "HEAD" && !NULL_BODY.has(status);
			const response = new Response(hasBody ? (d.Readable.toWeb(stream) as any) : null, { status: status < 200 ? 200 : status, statusText: res.statusMessage ?? "", headers: rh });
			if (!hasBody) res.resume();
			Object.defineProperty(response, "url", { value: url.href });
			Object.defineProperty(response, "redirected", { value: redirected });
			if (REDIRECT.has(status) && redirect === "manual") Object.defineProperty(response, "type", { value: "basic" });
			return response;
		}
	}
	return guestFetch as typeof fetch;
}
