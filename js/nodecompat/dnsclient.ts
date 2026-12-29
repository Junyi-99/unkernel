// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// What dns.Resolver asks of C++: cares_wrap's ChannelWrap (src/cares_wrap.cc
// over c-ares), on the guest's own sockets, as the platform's would ask the
// platform's name servers over its network. A query goes to the servers in
// turn over UDP, and again over TCP if the answer did not fit; the servers
// are those of the guest's /etc/resolv.conf unless the program sets some.

import type { ModuleDeps } from "./nodemods.ts";

/** Types of records (RFC 1035 and later ones). */
const T = { A: 1, NS: 2, CNAME: 5, SOA: 6, PTR: 12, MX: 15, TXT: 16, AAAA: 28, SRV: 33, NAPTR: 35, TLSA: 52, ANY: 255, CAA: 257 } as const;
/** What an answer without records says, by its code. */
const RCODE = ["ENODATA", "EFORMERR", "ESERVFAIL", "ENOTFOUND", "ENOTIMP", "EREFUSED"];
/** setServers() while a query runs (cares_wrap.h). */
const ESETSRVPENDING = -1000;
/** c-ares's, where neither the program nor resolv.conf says otherwise. */
const TIMEOUT = 2000;
const DNS_PORT = 53;

interface Rr {
	type: number;
	ttl: number;
	/** Its data: where it is in the message (names in it may point elsewhere). */
	at: number;
	end: number;
}
interface Server {
	family: 4 | 6;
	address: string;
	port: number;
}
interface Query {
	name: string;
	type: number;
	/** The message without the first two bytes, which are its id. */
	body: Uint8Array;
	/** Tries so far. */
	tries: number;
	/** What the last one that failed says. */
	error: string;
	timer?: NodeJS.Timeout;
	/** Take back what the current try waits with. */
	drop?: () => void;
	done(error: string | null, message?: Uint8Array): void;
}

class Malformed extends Error {}

/** Reads one message. */
class Message {
	readonly buf: Buffer;
	constructor(buf: Buffer) {
		this.buf = buf;
	}
	get id(): number { return this.buf.readUInt16BE(0); }
	get rcode(): number { return this.buf[3]! & 15; }
	get truncated(): boolean { return !!(this.buf[2]! & 2); }
	/** A domain name at `at`, as text, and where it ends. */
	name(at: number): [string, number] {
		const { buf } = this;
		let text = "", end = -1;
		for (let hops = 0; ;) {
			const n = buf[at++];
			if (n === undefined || hops > 128) throw new Malformed();
			if (n >= 0xc0) {
				if (end < 0) end = at + 1;
				at = ((n & 0x3f) << 8) | (buf[at] ?? 0);
				hops++;
				continue;
			}
			if (!n) return [text, end < 0 ? at : end];
			if (n > 63 || at + n > buf.length) throw new Malformed();
			if (text) text += ".";
			for (const c of buf.subarray(at, at + n)) {
				const ch = String.fromCharCode(c);
				text += c < 0x21 || c > 0x7e ? `\\${String(c).padStart(3, "0")}` : /[.\\"();@$]/.test(ch) ? `\\${ch}` : ch;
			}
			at += n;
		}
	}
	/** The answers; throws if the message is not what it says it is. */
	answers(): Rr[] {
		const { buf } = this;
		let at = 12;
		for (let i = buf.readUInt16BE(4); i > 0; i--) at = this.name(at)[1] + 4;
		const all: Rr[] = [];
		for (let i = buf.readUInt16BE(6); i > 0; i--) {
			at = this.name(at)[1];
			if (at + 10 > buf.length) throw new Malformed();
			const type = buf.readUInt16BE(at), ttl = buf.readUInt32BE(at + 4) & 0x7fffffff, end = at + 10 + buf.readUInt16BE(at + 8);
			if (end > buf.length) throw new Malformed();
			if (buf.readUInt16BE(at + 2) === 1) all.push({ type, ttl, at: at + 10, end });
			at = end;
		}
		return all;
	}
	/** Whether this answers a question. */
	isFor(name: string, type: number): boolean {
		if (this.buf.length < 12 || !(this.buf[2]! & 0x80) || this.buf.readUInt16BE(4) !== 1) return false;
		const [asked, at] = this.name(12);
		return at + 4 <= this.buf.length && this.buf.readUInt16BE(at) === type && asked.toLowerCase() === name.toLowerCase();
	}
	/** Strings of a length each. */
	strings(at: number, end: number): Buffer[] {
		const all: Buffer[] = [];
		while (at < end) {
			const n = this.buf[at++]!;
			if (at + n > end) throw new Malformed();
			all.push(this.buf.subarray(at, (at += n)));
		}
		return all;
	}
}

/** The name of a query as a message has it. */
function encodeName(name: string): number[] | undefined {
	const out: number[] = [];
	const labels = name.replace(/\.$/, "");
	if (labels) for (const label of labels.split(".")) {
		const bytes = [...new TextEncoder().encode(label)];
		if (!bytes.length || bytes.length > 63) return undefined;
		out.push(bytes.length, ...bytes);
	}
	out.push(0);
	return out.length > 255 ? undefined : out;
}

export function createChannelWrap(d: ModuleDeps, require: (id: string) => any, internalBinding: (name: string) => any) {
	const platform = d.lib.internalBinding("cares_wrap") as any;
	const uv = d.lib.internalBinding("uv") as Record<string, number>;
	const { AsyncResource } = d.builtin("async_hooks") as typeof import("node:async_hooks");
	const { Buffer: Buf } = d.builtin("buffer") as typeof import("node:buffer");
	const { setTimeout, clearTimeout, setImmediate } = d.builtin("timers") as typeof import("node:timers");
	const isIP = (s: string): number => require("net").isIP(s);
	const read = (path: string): string => {
		try {
			return d.builtin("fs").readFileSync(path, "latin1");
		} catch {
			return "";
		}
	};

	/** The bytes of an IPv6 address. */
	const v6Bytes = (address: string): Uint8Array => platform.convertIpv6StringToBuffer(address);
	const address = (m: Message, r: Rr): string => {
		if (r.type === T.A) return m.buf.subarray(r.at, r.at + 4).join(".");
		const groups: string[] = [];
		for (let i = r.at; i < r.at + 16; i += 2) groups.push(m.buf.readUInt16BE(i).toString(16));
		return platform.canonicalizeIP(groups.join(":"));
	};

	// What each query makes of the records, as cares_wrap.cc has it.
	const value: Record<number, (m: Message, r: Rr) => unknown> = {
		[T.A]: address,
		[T.AAAA]: address,
		[T.NS]: (m, r) => m.name(r.at)[0],
		[T.CNAME]: (m, r) => m.name(r.at)[0],
		[T.PTR]: (m, r) => m.name(r.at)[0],
		[T.MX]: (m, r) => ({ exchange: m.name(r.at + 2)[0], priority: m.buf.readUInt16BE(r.at), type: "MX" }),
		[T.TXT]: (m, r) => m.strings(r.at, r.end).map((b) => b.toString("latin1")),
		[T.SRV]: (m, r) => ({ name: m.name(r.at + 6)[0], port: m.buf.readUInt16BE(r.at + 4), priority: m.buf.readUInt16BE(r.at), weight: m.buf.readUInt16BE(r.at + 2), type: "SRV" }),
		[T.CAA]: (m, r) => {
			const n = m.buf[r.at + 1]!;
			return { critical: m.buf[r.at], type: "CAA", [m.buf.toString("latin1", r.at + 2, r.at + 2 + n)]: m.buf.toString("latin1", r.at + 2 + n, r.end) };
		},
		[T.TLSA]: (m, r) => ({ certUsage: m.buf[r.at], selector: m.buf[r.at + 1], match: m.buf[r.at + 2], data: new Uint8Array(m.buf.subarray(r.at + 3, r.end)).buffer }),
		[T.NAPTR]: (m, r) => {
			let at = r.at + 4;
			const [flags, service, regexp] = [0, 0, 0].map(() => {
				const n = m.buf[at++]!;
				return m.buf.toString("latin1", at, (at += n));
			});
			return { flags, service, regexp, replacement: m.name(at)[0], order: m.buf.readUInt16BE(r.at), preference: m.buf.readUInt16BE(r.at + 2) };
		},
		[T.SOA]: (m, r) => {
			const [nsname, second] = m.name(r.at);
			const [hostmaster, at] = m.name(second);
			const [serial, refresh, retry, expire, minttl] = [0, 4, 8, 12, 16].map((o) => m.buf.readUInt32BE(at + o));
			return { nsname, hostmaster, serial, refresh, retry, expire, minttl };
		},
	};
	/** The record an ANY query gives, in the order Node looks for them. */
	const ANY: Array<[type: number, name: string, make: (v: any, r: Rr) => Record<string, unknown>]> = [
		[T.A, "A", (v, r) => ({ address: v, ttl: r.ttl })], [T.AAAA, "AAAA", (v, r) => ({ address: v, ttl: r.ttl })], [T.MX, "MX", (v) => v],
		[T.NS, "NS", (v) => ({ value: v })], [T.TXT, "TXT", (v) => ({ entries: v })], [T.SRV, "SRV", (v) => v], [T.PTR, "PTR", (v) => ({ value: v })],
		[T.NAPTR, "NAPTR", (v) => v], [T.SOA, "SOA", (v) => v], [T.TLSA, "TLSA", (v) => v], [T.CAA, "CAA", (v) => v],
	];
	/** oncomplete()'s arguments for an answer. */
	function parse(m: Message, type: number): unknown[] {
		const all = m.answers();
		const of = (t: number) => all.filter((r) => r.type === t);
		if (type === T.ANY) {
			const records: object[] = ANY.flatMap(([t, name, make]) => of(t).map((r) => ({ ...make(value[t]!(m, r), r), type: name })));
			const alias = of(T.A).length ? undefined : of(T.CNAME).pop();
			if (alias) records.unshift({ value: value[T.CNAME]!(m, alias), type: "CNAME" });
			return records.length ? [null, records] : ["ENODATA"];
		}
		const found = of(type);
		if (!found.length) return ["ENODATA"];
		const values = found.map((r) => value[type]!(m, r));
		if (type === T.SOA) return [null, values[0]];
		if (type === T.CNAME) return [null, values.slice(-1)];
		if (type !== T.A && type !== T.AAAA) return [null, values];
		// An address is good for as long as the aliases that lead to it.
		const alias = Math.min(...of(T.CNAME).map((r) => r.ttl));
		return [null, values, found.map((r) => Math.min(r.ttl, alias))];
	}

	/** A socket connected to a server, for the queries that wait for it. */
	class Conn {
		readonly queries = new Map<number, Query>();
		#udp: any;
		#closed: () => void;
		constructor(server: Server, local: string | undefined, fail: (q: Query) => void, answer: (q: Query, m: Message) => void, closed: () => void) {
			const { UDP } = internalBinding("udp_wrap");
			this.#closed = closed;
			const udp = (this.#udp = new UDP());
			const v6 = server.family === 6;
			const e = (local ? udp[v6 ? "bind6" : "bind"](local, 0, 0) : 0) || udp[v6 ? "connect6" : "connect"](server.address, server.port);
			udp.onmessage = (n: number, _handle: unknown, data: Buffer) => {
				// Nobody listens there.
				if (n < 0) return this.#fail(fail);
				const m = new Message(data);
				const q = data.length >= 12 ? this.queries.get(m.id) : undefined;
				try {
					// (What is not an answer to the question, or no message, is not looked at: the right one may come.)
					if (!q || !m.isFor(q.name, q.type)) return;
					if (!m.truncated) m.answers();
				} catch {
					return;
				}
				this.remove(m.id);
				answer(q, m);
			};
			if (e) d.process.nextTick(() => this.#fail(fail));
			else udp.recvStart();
		}
		#fail(fail: (q: Query) => void): void {
			for (const [id, q] of [...this.queries]) {
				this.remove(id);
				fail(q);
			}
		}
		send(id: number, q: Query): void {
			this.queries.set(id, q);
			const { SendWrap } = internalBinding("udp_wrap");
			this.#udp.send(new SendWrap(), [Buf.from([id >> 8, id & 255]), q.body], 2, false);
		}
		remove(id: number): void {
			if (!this.queries.delete(id) || this.queries.size) return;
			this.#closed();
			this.#udp.close();
		}
	}

	class ChannelWrap {
		#timeout: number;
		#tries: number;
		#maxTimeout: number;
		#servers: Server[] | undefined;
		/** Those of resolv.conf, which is read again after a query none of them answered. */
		#isDefault = true;
		#local: { 4?: string; 6?: string } = {};
		#queries = new Set<Query>();
		#conns = new Map<Server, Conn>();
		/** Completed, but the program does not know it yet. */
		#completing = 0;

		constructor(timeout: number, tries: number, maxTimeout: number) {
			this.#timeout = timeout;
			this.#tries = tries;
			this.#maxTimeout = maxTimeout;
		}
		#config(): Server[] {
			if (this.#servers) return this.#servers;
			const text = read("/etc/resolv.conf");
			const servers: Server[] = [];
			for (const [, s] of text.matchAll(/^[ \t]*nameserver[ \t]+(\S+)/gm)) {
				const family = isIP(s!.replace(/%.*/, ""));
				if (family) servers.push({ family: family as 4 | 6, address: s!, port: DNS_PORT });
			}
			const seconds = /^[ \t]*options\b.*\btimeout:(\d+)/m.exec(text)?.[1];
			if (this.#timeout <= 0) this.#timeout = Number(seconds ?? 0) * 1000 || TIMEOUT;
			return (this.#servers = servers.length ? servers : [{ family: 4, address: "127.0.0.1", port: DNS_PORT }]);
		}

		getServers(): Array<[string, number]> { return this.#config().map((s) => [s.address, s.port]); }
		setServers(list: Array<[family: 4 | 6, address: string, port: number]>): number {
			if (this.#queries.size || this.#completing) return ESETSRVPENDING;
			this.#config();
			this.#isDefault = false;
			this.#servers = list.map(([family, address, port]) => ({ family, address, port }));
			return 0;
		}
		setLocalAddress(first: string, second?: string): void {
			const { ERR_INVALID_ARG_VALUE } = require("internal/errors").codes;
			const local: { 4?: string; 6?: string } = {};
			for (const a of [first, second]) {
				if (a === undefined) continue;
				const family = isIP(a) as 0 | 4 | 6;
				if (!family) throw Object.assign(new Error("Invalid IP address."), { code: "ERR_INVALID_ARG_VALUE" });
				if (local[family]) throw new ERR_INVALID_ARG_VALUE.HideStackFramesError("ipv6", a, `Cannot specify two IPv${family} addresses.`);
				local[family] = a;
			}
			this.#local = local;
		}
		cancel(): void {
			for (const q of [...this.#queries]) this.#end(q, "ECANCELLED");
		}

		#start(name: string, type: number, done: Query["done"]): void {
			const encoded = encodeName(name);
			const q: Query = { name: name.replace(/\.$/, ""), type, tries: 0, error: "ETIMEOUT", done, body: new Uint8Array() };
			this.#queries.add(q);
			if (!encoded) return this.#end(q, "EBADNAME");
			// Not for name servers to know (RFC 7686).
			if (/(^|\.)onion$/i.test(q.name)) return this.#end(q, "ENOTFOUND");
			// One question, with recursion wanted.
			q.body = Uint8Array.from([1, 0, 0, 1, 0, 0, 0, 0, 0, 0, ...encoded, type >> 8, type & 255, 0, 1]);
			this.#try(q);
		}
		/** Ask the next server. */
		#try(q: Query): void {
			const servers = this.#config();
			if (!servers.length) return this.#end(q, "ESERVFAIL");
			if (q.tries >= servers.length * this.#tries) return this.#end(q, q.error);
			const server = servers[q.tries % servers.length]!;
			// Longer in each round, by a part that differs, so that many who ask do not do it at once.
			const round = Math.floor(q.tries++ / servers.length);
			let ms = this.#timeout * 2 ** round;
			if (this.#maxTimeout) ms = Math.min(ms, this.#maxTimeout);
			if (round) ms = Math.max(this.#timeout, ms - Math.random() * ms / 2);
			let conn = this.#conns.get(server);
			if (!conn) {
				conn = new Conn(server, this.#local[server.family], (query) => this.#again(query, "ECONNREFUSED"),
					(query, m) => (m.truncated ? this.#overTcp(query, server) : this.#answered(query, m)), () => this.#conns.delete(server));
				this.#conns.set(server, conn);
			}
			const { randomInt } = d.builtin("crypto") as typeof import("node:crypto");
			let id: number;
			do id = randomInt(65536); while (conn.queries.has(id));
			q.drop = () => conn.remove(id);
			q.timer = setTimeout(() => this.#again(q, "ETIMEOUT"), ms);
			conn.send(id, q);
		}
		#stop(q: Query): void {
			clearTimeout(q.timer);
			q.drop?.();
			q.drop = undefined;
		}
		#again(q: Query, error: string): void {
			this.#stop(q);
			q.error = error;
			this.#try(q);
		}
		#answered(q: Query, m: Message): void {
			this.#end(q, m.rcode ? RCODE[m.rcode] ?? "ESERVFAIL" : null, m);
		}
		#overTcp(q: Query, server: Server): void {
			clearTimeout(q.timer);
			const socket: import("node:net").Socket = require("net").connect({ host: server.address, port: server.port, localAddress: this.#local[server.family] });
			let got = Buf.alloc(0);
			q.drop = () => socket.destroy();
			q.timer = setTimeout(() => this.#again(q, "ETIMEOUT"), this.#timeout);
			socket.on("error", () => this.#again(q, "ECONNREFUSED"));
			socket.on("end", () => this.#again(q, "ECONNREFUSED"));
			socket.on("data", (data: Buffer) => {
				got = Buf.concat([got, data]);
				if (got.length < 2 || got.length < 2 + got.readUInt16BE(0)) return;
				const m = new Message(got.subarray(2, 2 + got.readUInt16BE(0)));
				let good = false;
				try {
					good = m.isFor(q.name, q.type) && !!m.answers();
				} catch { /* no message */ }
				if (good) this.#answered(q, m);
				else this.#again(q, "EBADRESP");
			});
			const length = q.body.length + 2;
			socket.write(Buf.concat([Buf.from([length >> 8, length & 255, 0, 0]), q.body]));
		}
		#end(q: Query, error: string | null, m?: Message): void {
			this.#stop(q);
			this.#queries.delete(q);
			if (this.#isDefault && (error === "ECONNREFUSED" || error === "ETIMEOUT") && !this.#queries.size) this.#servers = undefined;
			this.#completing++;
			setImmediate(() => {
				this.#completing--;
				q.done(error, m?.buf);
			});
		}

		#query(req: any, name: string, type: number): number {
			const scope = new AsyncResource("QUERYWRAP");
			const tell = (...args: unknown[]) => scope.runInAsyncScope(req.oncomplete, req, ...args);
			// (The part of a name that is not ASCII is written as in a URL.)
			const ascii = /[^\0-\x7f]/.test(name) ? (d.builtin("url") as typeof import("node:url")).domainToASCII(name) : name;
			this.#start(ascii, type, (error, message) => {
				if (error) return tell(error);
				let result: unknown[];
				try {
					result = parse(new Message(message as Buffer), type);
				} catch {
					result = ["EBADRESP"];
				}
				tell(...result);
			});
			return 0;
		}
		queryAny(req: unknown, name: string): number { return this.#query(req, name, T.ANY); }
		queryA(req: unknown, name: string): number { return this.#query(req, name, T.A); }
		queryAaaa(req: unknown, name: string): number { return this.#query(req, name, T.AAAA); }
		queryCaa(req: unknown, name: string): number { return this.#query(req, name, T.CAA); }
		queryCname(req: unknown, name: string): number { return this.#query(req, name, T.CNAME); }
		queryMx(req: unknown, name: string): number { return this.#query(req, name, T.MX); }
		queryNs(req: unknown, name: string): number { return this.#query(req, name, T.NS); }
		queryTxt(req: unknown, name: string): number { return this.#query(req, name, T.TXT); }
		queryTlsa(req: unknown, name: string): number { return this.#query(req, name, T.TLSA); }
		querySrv(req: unknown, name: string): number { return this.#query(req, name, T.SRV); }
		queryPtr(req: unknown, name: string): number { return this.#query(req, name, T.PTR); }
		queryNaptr(req: unknown, name: string): number { return this.#query(req, name, T.NAPTR); }
		querySoa(req: unknown, name: string): number { return this.#query(req, name, T.SOA); }
		/** The names of an address: those /etc/hosts has, or else the name servers. */
		getHostByAddr(req: any, address: string): number {
			const family = isIP(address);
			if (!family) return uv.UV_EINVAL!;
			const same = (a: string) => isIP(a) === family && (a === address || (family === 6 && platform.canonicalizeIP(a) === platform.canonicalizeIP(address)));
			const names = read("/etc/hosts").split("\n").map((line) => line.replace(/#.*/, "").trim().split(/\s+/)).filter(([a]) => same(a!)).flatMap(([, ...all]) => all);
			if (names.length) {
				const scope = new AsyncResource("QUERYWRAP");
				this.#completing++;
				setImmediate(() => {
					this.#completing--;
					scope.runInAsyncScope(req.oncomplete, req, null, [...new Set(names)]);
				});
				return 0;
			}
			return this.#query(req, family === 4 ? `${address.split(".").reverse().join(".")}.in-addr.arpa`
				: `${[...v6Bytes(address)].reverse().map((b) => `${(b & 15).toString(16)}.${(b >> 4).toString(16)}`).join(".")}.ip6.arpa`, T.PTR);
		}
	}
	return ChannelWrap;
}
