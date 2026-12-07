// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A Wisp v1 server on the dev server itself, at /wisp/, for a machine or a
// browser that cannot reach a public one: only when KW_WISP names it
// (KW_WISP=/wisp/, which also makes it the page's default, net.ts).
//
// It is a proxy for whoever can reach the dev server, any client and any web
// page's WebSocket alike, so: TCP only, to public addresses only. Not for a
// deployed page.

import net from "node:net";
import dns from "node:dns";
import type { Plugin } from "vite";
import { acceptWebSocket } from "../../test/ws-server.ts";

const PATH = "/wisp/";
const CREDIT = 128;
const CONNECT = 1, DATA = 2, CONTINUE = 3, CLOSE = 4;
const CLOSED = 0x02, FAILED = 0x03, BLOCKED = 0x48;

const private_ = new net.BlockList();
for (const [address, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16], ["224.0.0.0", 3]] as const)
	private_.addSubnet(address, bits);
private_.addAddress("::", "ipv6");
private_.addAddress("::1", "ipv6");
private_.addSubnet("fc00::", 7, "ipv6");
private_.addSubnet("fe80::", 10, "ipv6");
const isPrivate = (address: string) => private_.check(address, net.isIPv6(address) ? "ipv6" : "ipv4");

/** The names' addresses, if all are public. */
const lookup: net.LookupFunction = (host, options, done) => {
	dns.lookup(host, { ...options, all: true }, (error, found) => {
		if (!error && found.some((a) => isPrivate(a.address))) error = Object.assign(new Error(`${host} is not a public address`), { code: "EACCES" });
		if (error) return done(error, "", 4);
		if (options.all) (done as (e: null, a: dns.LookupAddress[]) => void)(null, found);
		else done(null, found[0]!.address, found[0]!.family);
	});
};

function serve(ws: { send(payload: Uint8Array): void }, streams: Map<number, { socket: net.Socket; got: number }>, message: Buffer): void {
	const packet = (type: number, id: number, payload: Uint8Array) => {
		const b = Buffer.alloc(5 + payload.length);
		b[0] = type;
		b.writeUInt32LE(id, 1);
		b.set(payload, 5);
		ws.send(b);
	};
	const word = (n: number) => {
		const b = Buffer.alloc(4);
		b.writeUInt32LE(n);
		return b;
	};
	if (message.length < 5) return;
	const type = message[0], id = message.readUInt32LE(1);
	if (type === CONNECT && message.length > 8) {
		const host = message.subarray(8).toString(), port = message.readUInt16LE(6);
		if (message[5] !== 1 || (net.isIP(host) && isPrivate(host))) return packet(CLOSE, id, Buffer.from([BLOCKED]));
		const socket = net.connect({ host, port, lookup });
		streams.set(id, { socket, got: 0 });
		socket.on("data", (data) => packet(DATA, id, data));
		socket.on("error", () => {});
		socket.on("close", (failed) => {
			if (streams.delete(id)) packet(CLOSE, id, Buffer.from([failed ? FAILED : CLOSED]));
		});
	} else if (type === DATA) {
		const stream = streams.get(id);
		if (!stream) return;
		stream.socket.write(message.subarray(5));
		if (++stream.got % (CREDIT / 2) === 0) packet(CONTINUE, id, word(CREDIT));
	} else if (type === CLOSE) {
		streams.get(id)?.socket.destroy();
		streams.delete(id);
	}
}

export function wispPlugin(): Plugin {
	return {
		name: "unkernel:wisp",
		configureServer(server) {
			if (!(process.env.KW_WISP ?? "").split(",").some((u) => u.trim() === PATH)) return;
			server.httpServer?.on("upgrade", (req, socket, head) => {
				if (req.url !== PATH) return;
				const streams = new Map<number, { socket: net.Socket; got: number }>();
				const ws = acceptWebSocket(req, socket, head, (m) => serve(ws, streams, m), () => {
					for (const s of streams.values()) s.socket.destroy();
					streams.clear();
				});
				const first = Buffer.alloc(9);
				first[0] = CONTINUE;
				first.writeUInt32LE(CREDIT, 5);
				ws.send(first);
			});
			server.config.logger.info(`  Wisp server for the page at ${PATH} (TCP to public addresses)`);
		},
	};
}
