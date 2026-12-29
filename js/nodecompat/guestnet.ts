// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The modules of Node that reach processes and the network, against the
// guest (svc.ts has the wire, childproc.ts, net.ts, dns.ts, http.ts the
// modules): runtime.ts asks builtin(name) for them.

import { createChildProcess } from "./childproc.ts";
import { createDns } from "./dns.ts";
import { createFetch } from "./fetch.ts";
import { createHttp } from "./http.ts";
import { Args } from "./protocol.ts";
import { createNet } from "./net.ts";
import type { LibOwner } from "./internals.ts";
import { createNodeChildProcess, hasChildBinding, isOwnChild } from "./nodechild.ts";
import { createNodeHttp, type NodeLib } from "./nodelib.ts";
import { createTls } from "./tls.ts";
import { createSvc, EV, FSOP, type Svc } from "./svc.ts";
import type { Bridge } from "./guestfs.ts";

export interface GuestNetDeps {
	port: { post(msg: unknown, transfer?: Transferable[]): void; onMessage(cb: (msg: any) => void): void; arrived?(): readonly any[] };
	bridge: Bridge;
	/** The guest has the process and socket service (protocol version 3). */
	available: boolean;
	/** In a program started with --permission: what it may do, and lib's internal modules that know. */
	permission?: { check(scope: "child", resource: string): void; internal(id: string): unknown };
	/** svc.ts's nextId. */
	nextId?(): number;
	hold(d: number): void;
	plat: { require(name: string): any; nodeLib?: NodeLib; fsLib?: NodeLib; tls?: (deps: { fs: any; spawn(file: string, args: string[], options: object): any; env(): Record<string, string | undefined> }) => any };
	process: any;
	cwd(): string;
	readFile(path: string): string | undefined;
	unlink(path: string): void;
	writeFile(path: string, data: Uint8Array): void;
	/** The guest's node:fs, for a platform's own node:tls. */
	fs: unknown;
	/** One of these modules as Node's own lib/ has it (modules/net.ts); undefined where the platform cannot run it. */
	compiled(name: string): any;
}

/** The names builtin() answers for. */
export const GUEST_MODULES = ["child_process", "net", "dns", "dns/promises", "http", "https", "tls", "_http_agent", "_http_client", "_http_common", "_http_incoming", "_http_outgoing", "_http_server"] as const;

const ENOSYS = 38;

export function createGuestNet(d: GuestNetDeps) {
	let svc: Svc | undefined;
	const cache = new Map<string, any>();
	const need = (): Svc => {
		if (!d.available) throw Object.assign(new Error("this needs a newer guest: its kwcmd has no process and socket service (protocol version 3): update the base image"), { code: "ERR_UNSUPPORTED_BUILTIN" });
		if (!svc) {
			svc = createSvc({ post: (data) => d.port.post({ t: "svc", data }, [data.buffer]), bridge: d.bridge, nextId: d.nextId, tell: d.nextId && ((m) => d.port.post(m)), arrived: () => (d.port.arrived?.() ?? []).filter((m) => m.t === "svcev").map((m) => m.data) });
			d.port.onMessage((m) => {
				if (m.t === "svcev") svc!.onEvent(m.data);
			});
		}
		return svc;
	};
	const lazy = <T>(name: string, make: () => T): T => {
		if (!cache.has(name)) cache.set(name, make());
		return cache.get(name);
	};
	const plat = d.plat;
	// Node's own net and all that is built on it, where the platform can run it and the guest's kwcmd has what it needs;
	// the modules written here elsewhere, or with NODECOMPAT_NET=own in the environment (to compare the two).
	let isNode: boolean | undefined;
	const node = (name: string): any => {
		isNode ??= !!plat.nodeLib && d.process.env.NODECOMPAT_NET !== "own" && (!d.available || need().call(FSOP.CHANFD, new Args().u32(0).u8(0)).errno !== ENOSYS);
		return isNode ? d.compiled(name) : undefined;
	};
	const net = () => lazy("net", () => createNet({
		svc: need(), hold: d.hold, Buffer: plat.require("buffer").Buffer, EventEmitter: plat.require("events").EventEmitter,
		Duplex: plat.require("stream").Duplex, host: plat.require("net"), addAbortSignal: plat.require("stream").addAbortSignal,
		isTlsSocket: (o) => o instanceof plat.require("tls").TLSSocket, warn: (m, t) => d.process.emitWarning(m, t),
	}));
	const dns = () => lazy("dns", () => createDns({ svc: need(), hold: d.hold, host: plat.require("net"), readFile: d.readFile }));
	// Node's own child_process where the platform can run it; the one written here elsewhere, or with
	// NODECOMPAT_CP=own in the environment (to compare the two).
	const nodeCp = () => lazy("child_process:node", () => createNodeChildProcess((plat.nodeLib ?? plat.fsLib)!, {
		svc: need(), hold: d.hold, Buffer: plat.require("buffer").Buffer, Duplex: plat.require("stream").Duplex,
		nextTick: (fn) => d.process.nextTick(fn), process: d.process, unlink: d.unlink, writeFile: d.writeFile, net, timers: plat.require("timers"),
		...d.permission && { allowed: (file: string) => d.permission!.check("child", file), internal: d.permission.internal },
	}));
	const ownNode = () => !!(plat.nodeLib ?? plat.fsLib) && d.process.env.NODECOMPAT_CP !== "own";
	const cp = () => lazy("child_process", () => createChildProcess({
		svc: need(), hold: d.hold, Buffer: plat.require("buffer").Buffer, EventEmitter: plat.require("events").EventEmitter,
		Readable: plat.require("stream").Readable, Writable: plat.require("stream").Writable, process: d.process, cwd: d.cwd,
		util: plat.require("util"), net, unlink: d.unlink, writeFile: d.writeFile,
	}));

	const tls = () => lazy("tls", () => plat.tls
		? plat.tls({ fs: d.fs, spawn: (file, args, options) => (ownNode() ? nodeCp().module : cp().module).spawn(file, args, options), env: () => d.process.env })
		: createTls({ net: net(), host: plat.require("tls"), env: () => d.process.env }));
	// Node's own http where the platform can run it; the one written here elsewhere, or with
	// NODECOMPAT_HTTP=own in the environment (to compare the two).
	const http = (): { http: any; https: () => any; internal?: (id: string) => any } => lazy("http", () => {
		if (plat.nodeLib && d.process.env.NODECOMPAT_HTTP !== "own") {
			const lib = createNodeHttp(plat.nodeLib, { net, tls, process: d.process });
			return { get http() { return lib.http(); }, https: lib.https, internal: lib.load };
		}
		return createHttp({
			Buffer: plat.require("buffer").Buffer, EventEmitter: plat.require("events").EventEmitter, Readable: plat.require("stream").Readable,
			Writable: plat.require("stream").Writable, net: net(), tls, hostHttp: plat.require("http"), URL,
		});
	});

	/** Node's internal/child_process and its bindings, made when one is asked for. */
	const childOwner: LibOwner = {
		owns: (id) => ownNode() && isOwnChild(id),
		get: (id) => nodeCp().owner.get(id),
		binding: (name) => (ownNode() && hasChildBinding(name) ? nodeCp().owner.binding(name) : undefined),
	};

	return {
		childOwner,
		/** The process and socket service itself (nodemods.ts). */
		svc: need,
		/** The guest-network fetch to install as the global one. */
		fetch: (hostFetch: typeof fetch) => createFetch({ http: node("http") ?? http().http, https: () => node("https") ?? http().https(), zlib: plat.require("zlib"), Readable: plat.require("stream").Readable, hostFetch }),
		builtin(name: string): any {
			const m = node(name);
			if (m) return m;
			switch (name) {
				case "child_process": return ownNode() ? nodeCp().module : cp().module;
				case "net": return net();
				case "dns": return dns();
				case "dns/promises": return dns().promises;
				case "http": return http().http;
				case "https": return http().https();
				case "tls": return tls();
			}
			if (name.startsWith("_http_")) return http().internal?.(name);
			return undefined;
		},
		kill: (pid: number, sig?: number | string) => cp().kill(pid, sig),
		/** fs.watch (fsbinding.ts): what inotify sees at an absolute path. */
		watch(path: string, event: (change: boolean, name: Uint8Array) => void) {
			// Without the service (an older guest) as where there is no inotify.
			if (!d.available) return { errno: 38, close() {}, ref() {}, unref() {} };
			const s = need();
			let held = false, open = true;
			const hold = (on: boolean) => {
				if (on !== held) d.hold(on ? 1 : -1);
				held = on;
			};
			const id = s.alloc({ event: (kind, p) => { if (open && kind === EV.WATCHED) event(!!p[0], p.subarray(1)); } });
			const errno = s.watch(id, path);
			if (errno) s.forget(id);
			else hold(true);
			return {
				errno,
				close() {
					if (!open) return;
					open = false;
					hold(false);
					s.free(id);
				},
				ref: () => { if (open) hold(true); },
				unref: () => hold(false),
			};
		},
		/** In a forked child: the IPC channel to the parent. */
		ipcChild(path: string): void {
			cp().ipcChild(path);
		},
		/** The same where the parent runs Node's own child_process, or is a real Node: over an inherited descriptor. */
		forkChild(fd: number, serialization: string): void {
			(node("child_process") ?? nodeCp().module)._forkChild(fd, serialization);
		},
	};
}
