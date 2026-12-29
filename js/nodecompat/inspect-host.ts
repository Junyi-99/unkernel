// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The inspector's port of a program (--inspect, inspector.open()): Node's
// HTTP and WebSocket server (src/inspector_socket_server.cc), on the guest's
// network and served from here, the host's end.
//
//   guest's debugger --ws--> kwcmd's socket --svc frames--> this server
//        --InspectSession (inspect-node.ts)--> the V8 inspector of the
//        program's worker, which the platform reaches also while it is paused
//
// Why here: a program that is paused, or busy in a loop, runs no event loop,
// so nothing in its own worker can serve a socket. The host's thread stays
// responsive, and so does the guest process (kwcmd) that has the sockets: the
// channels of this server are of the same process and socket service that
// the program uses (svc.ts), with ids from a range of their own.
//
// The program opens and closes the port with messages (inspectorbinding.ts,
// `t: "inspect"`), and waits for the answer in a buffer of the message's.
// The same messages carry the sessions a worker thread of the program has
// with the program's main thread (Session.connectToMainThread()).
//
// Nothing listens on the host, and a session reaches the threads of this one
// program only: the platform's own inspector.open() is never called, and the
// other workers there are, which the platform shows too, are let go at once.
//
// Limits: a debugger that is still connected when the program has ended keeps
// the guest process, as in Node, but there is no engine to ask anything any
// more (nor can it ask to be told before, inspect-filter.ts). The runtime's own frames and scripts are there as Node's
// internal ones are, named node:nodecompat/... A browser's workers have no
// inspector a page can reach: no `inspect` there, and the program is told so.

import { createSvc, EV, ERRNAMES, i32, readAddr, u32, type Svc } from "./svc.ts";

/** A session with the V8 inspector of a thread. */
export interface InspectSession {
	/** A message of the protocol, JSON. */
	dispatch(message: string): void;
	close(): void;
}
export interface InspectTarget {
	/** Of the thread with this id, or the one that runs the program. */
	connect(on: { message(m: string): void; gone(): void }, thread?: number): InspectSession;
}

export interface InspectorDeps {
	target: InspectTarget;
	send(frame: Uint8Array): void;
	/** The guest process's stderr. */
	stderr(text: string): void;
	/** A message to the program (`wid`: to a worker thread of its, workers-host.ts). */
	post(m: object): void;
	version: string;
}

/** Channel ids: the program's count from 1, those the guest picks have bit 31. */
const FIRST = 0x40000000;
const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const enc = new TextEncoder(), dec = new TextDecoder();
const BAD = "HTTP/1.0 400 Bad Request\r\nContent-Type: text/html; charset=UTF-8\r\n\r\nWebSockets request was expected\r\n";

/** The longest message of a debugger's. */
const LONGEST = 1 << 28;

/** Write the answer to a message the program waits for. One that is not the runtime's may have no room for it: it gets none. */
function answer(sab: unknown, value: object): void {
	const data = enc.encode(JSON.stringify(value));
	if (!(sab instanceof SharedArrayBuffer) || sab.byteLength < 8 + data.length) return;
	const ctl = new Int32Array(sab, 0, 2);
	new Uint8Array(sab, 8).set(data);
	ctl[1] = data.length;
	Atomics.store(ctl, 0, 1);
	Atomics.notify(ctl, 0);
}

/** What Node lets a browser's page ask for: an address or localhost, against DNS rebinding. */
function allowedHost(host: string | undefined): boolean {
	if (!host) return true;
	const name = host.replace(/:\d+$/, "").replace(/^\[(.*)\]$/, "$1").toLowerCase();
	return name === "localhost" || name === "localhost6" || name.includes(":") || /^\d{1,3}(\.\d{1,3}){3}$/.test(name);
}

function frame(opcode: number, data: Uint8Array): Uint8Array {
	const n = data.length, head = n < 126 ? 2 : n < 65536 ? 4 : 10;
	const f = new Uint8Array(head + n), v = new DataView(f.buffer);
	f[0] = 0x80 | opcode;
	if (head === 2) f[1] = n;
	else if (head === 4) {
		f[1] = 126;
		v.setUint16(2, n);
	} else {
		f[1] = 127;
		v.setBigUint64(2, BigInt(n));
	}
	f.set(data, head);
	return f;
}

export interface Inspector {
	/** A message of the program's with `t: "inspect"`. */
	message(m: any): void;
	/** An event of the socket service: whether it was one of this server's. */
	event(data: Uint8Array): boolean;
	/** The program has ended: resolves when no debugger is connected any more. */
	ended(): Promise<void>;
	/** The worker is about to be stopped: a thread that is paused in the debugger cannot be. */
	release(): void;
}

export function createInspector(d: InspectorDeps): Inspector {
	const mine = new Set<number>();
	let next = FIRST;
	// Only for its channels: the calls with an answer (spawnSync, ...) are the program's.
	const channels: Svc = createSvc({ post: d.send, bridge: undefined as never, nextId: () => next++ });
	interface Server { id: number; url: string; uuid: string; title: string; file: string; at: string; quiet: boolean; http: boolean }
	let server: Server | undefined;
	const clients = new Set<{ close(): void }>();
	const sessions = new Set<InspectSession>();
	/** Of connectToMainThread(), by the thread that has it and its number there. */
	const linked = new Map<string, InspectSession>();
	let drained: (() => void) | undefined;
	/** The worker is stopped: no more sessions with it, whatever is still on its way here. */
	let over = false;

	const connect = (on: { message(m: string): void; gone(): void }, thread?: number): InspectSession => {
		const s = d.target.connect(on, thread);
		const own: InspectSession = {
			dispatch: (m) => s.dispatch(m),
			close() {
				if (!sessions.delete(own)) return;
				s.close();
			},
		};
		sessions.add(own);
		return own;
	};

	function serve(id: number): void {
		let input = new Uint8Array(0), open = true;
		let session: InspectSession | undefined, upgraded = false;
		const parts: Uint8Array[] = [];
		const client = {
			close() {
				if (!open) return;
				open = false;
				mine.delete(id);
				channels.free(id);
				clients.delete(client);
				session?.close();
				if (!clients.size) drained?.();
			},
		};
		const reply = (text: string) => {
			channels.write(id, 0, enc.encode(text));
			channels.weof(id, 0);
		};
		const json = (value: string) => reply(`HTTP/1.0 200 OK\r\nContent-Type: application/json; charset=UTF-8\r\nCache-Control: no-cache\r\nContent-Length: ${enc.encode(value).length}\r\n\r\n${value}`);

		async function request(head: string): Promise<void> {
			const [line, ...rest] = head.split("\r\n");
			const headers = new Map(rest.map((h) => [h.slice(0, h.indexOf(":")).trim().toLowerCase(), h.slice(h.indexOf(":") + 1).trim()]));
			const [method, path] = line!.split(" ");
			const host = headers.get("host");
			const s = server;
			if (method !== "GET" || !path || !allowedHost(host) || !s) return reply(BAD);
			if (headers.get("upgrade")?.toLowerCase() === "websocket" && headers.has("sec-websocket-key")) {
				if (path !== `/${s.uuid}`) return reply(BAD);
				upgraded = true;
				const hash = new Uint8Array(await crypto.subtle.digest("SHA-1", enc.encode(headers.get("sec-websocket-key")! + GUID)));
				if (!open) return;
				channels.write(id, 0, enc.encode(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${btoa(String.fromCharCode(...hash))}\r\n\r\n`));
				d.stderr("Debugger attached.\n");
				clients.add(client);
				session = connect({ message: (m) => { if (open) channels.write(id, 0, frame(1, enc.encode(m))); }, gone() {} });
				return frames();
			}
			const at = path.replace(/\/$/, "");
			if (s.http && (at === "/json" || at === "/json/list")) {
				const address = `${host ?? s.at}/${s.uuid}`;
				const front = (page: string) => `devtools://devtools/bundled/${page}.html?experiments=true&v8only=true&ws=${address}`;
				return json(`[ ${JSON.stringify({
					description: "node.js instance", devtoolsFrontendUrl: front("js_app"), devtoolsFrontendUrlCompat: front("inspector"),
					faviconUrl: "https://nodejs.org/static/images/favicons/favicon.ico", id: s.uuid, title: s.title, type: "node", url: s.file, webSocketDebuggerUrl: `ws://${address}`,
				}, null, 2)} ]\n\n`);
			}
			if (at === "/json/version") return json(JSON.stringify({ Browser: `node.js/${d.version}`, "Protocol-Version": "1.1" }, null, 2));
			reply(BAD);
		}

		function frames(): void {
			while (open && input.length >= 2) {
				const v = new DataView(input.buffer, input.byteOffset, input.length);
				const last = !!(input[0]! & 0x80), opcode = input[0]! & 0x0f, masked = !!(input[1]! & 0x80);
				let n = input[1]! & 0x7f, o = 2;
				if (n === 126) {
					if (input.length < 4) return;
					n = v.getUint16(2);
					o = 4;
				} else if (n === 127) {
					if (input.length < 10) return;
					n = Number(v.getBigUint64(2));
					o = 10;
				}
				if (n > LONGEST) return client.close();
				if (masked) o += 4;
				if (input.length < o + n) return;
				const data = input.slice(o, o + n);
				if (masked) for (let i = 0; i < n; i++) data[i]! ^= input[o - 4 + (i & 3)]!;
				input = input.subarray(o + n);
				if (opcode === 8) {
					channels.write(id, 0, Uint8Array.of(0x88, 0));
					return client.close();
				}
				if (opcode === 9) channels.write(id, 0, frame(10, data));
				if (opcode > 2) continue;
				parts.push(data);
				if (!last) continue;
				const whole = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
				let at = 0;
				for (const p of parts.splice(0)) {
					whole.set(p, at);
					at += p.length;
				}
				session?.dispatch(dec.decode(whole));
			}
		}

		mine.add(id);
		channels.adopt(id, {
			event(kind, p) {
				if (kind === EV.DATA) {
					const more = p.subarray(1);
					channels.read(id, 0, more.length);
					const all = new Uint8Array(input.length + more.length);
					all.set(input);
					all.set(more, input.length);
					input = all;
					if (upgraded) {
						if (session) frames();
						return;
					}
					const text = dec.decode(input), end = text.indexOf("\r\n\r\n");
					if (end < 0) {
						if (input.length > 65536) client.close();
						return;
					}
					input = input.subarray(enc.encode(text.slice(0, end + 4)).length);
					request(text.slice(0, end)).catch(() => client.close());
				} else if (kind === EV.EOF || kind === EV.STREAMERR) client.close();
			},
		});
		channels.read(id, 0, 1 << 20);
	}

	function open(m: { host: string; port: number; title: string; file: string; publish: string[]; sab: unknown }): void {
		if (server) return answer(m.sab, { url: server.url });
		const id = channels.alloc({
			event(kind, p) {
				if (kind === EV.LISTENING) {
					const [{ address, port }] = readAddr(p, 0);
					const at = `${address.includes(":") ? `[${address}]` : address}:${port}`, uuid = crypto.randomUUID();
					server = { id, uuid, at, url: `ws://${at}/${uuid}`, title: m.title, file: m.file, quiet: !m.publish.includes("stderr"), http: m.publish.includes("http") };
					if (!server.quiet) d.stderr(`Debugger listening on ${server.url}\nFor help, see: https://nodejs.org/learn/getting-started/debugging\n`);
					answer(m.sab, { url: server.url, port });
				} else if (kind === EV.LISTENERR) {
					mine.delete(id);
					channels.free(id);
					const errno = i32(p);
					d.stderr(`Starting inspector on ${m.host}:${m.port} failed: ${ERRNAMES[errno]?.[1] ?? `error ${errno}`}\n`);
					answer(m.sab, {});
				} else if (kind === EV.ACCEPTED) serve(u32(p));
			},
		});
		mine.add(id);
		channels.listen(id, 0, m.host, m.port, 0);
	}

	function shut(): void {
		if (!server) return;
		mine.delete(server.id);
		channels.free(server.id);
		server = undefined;
	}

	return {
		message(m) {
			if (over) return;
			// The program can have made it up, and most of it is used later, when nothing catches what it would throw.
			const id = Number(m.id), wid = m.wid === undefined ? undefined : Number(m.wid);
			const key = `${wid ?? 0}:${id}`;
			const back = (rest: object) => d.post({ t: "inspect", id, ...(wid === undefined ? {} : { wid }), ...rest });
			switch (m.op) {
				case "open":
					return open({ host: String(m.host), port: Number(m.port) & 0xffff, title: String(m.title), file: String(m.file), publish: Array.isArray(m.publish) ? m.publish.map(String) : [], sab: m.sab });
				case "close":
					shut();
					for (const c of clients) c.close();
					return answer(m.sab, {});
				case "connect":
					linked.set(key, connect({ message: (message) => back({ message }), gone: () => back({ gone: true }) }));
					return;
				case "dispatch":
					return typeof m.message === "string" ? linked.get(key)?.dispatch(m.message) : undefined;
				case "disconnect":
					linked.get(key)?.close();
					linked.delete(key);
			}
		},
		event(data) {
			const id = u32(data);
			if (over || !mine.has(id)) return id >= FIRST && id < 0x80000000;
			channels.onEvent(data);
			return true;
		},
		ended() {
			shut();
			if (!clients.size) return Promise.resolve();
			d.stderr("Waiting for the debugger to disconnect...\n");
			return new Promise((resolve) => (drained = resolve));
		},
		release() {
			over = true;
			shut();
			for (const s of [...sessions]) s.close();
			for (const c of [...clients]) c.close();
		},
	};
}
