// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// What Node's lib/dgram.js gets from C++ (internalBinding 'udp_wrap',
// src/udp_wrap.cc over libuv), on the guest's datagram sockets: a handle is
// a channel of kwcmd's (svc.ts) that keeps the datagrams apart, with their
// addresses. What is synchronous in Node (bind, the addresses, the options)
// waits for the guest. A send does not: it completes when the guest has
// done it, which Node's lib allows for.

import { track, untrack } from "./handles.ts";
import { Args } from "./protocol.ts";
import type { Bridge } from "./guestfs.ts";
import type { ModuleDeps } from "./nodemods.ts";
import { ERRNAMES, EV, FSOP, i32, readAddr, SVCOP, type Addr, type ChanHandler, type Svc } from "./svc.ts";

const E = { EBADF: 9, EINVAL: 22, ENOSYS: 38, EDESTADDRREQ: 89, EMSGSIZE: 90, EISCONN: 106, ENOTCONN: 107 };
/** UDPCTL's operations (kwcmd.c op_udpctl()). */
const CTL = {
	FD: 0, SOCKNAME: 1, PEERNAME: 2, CONNECT: 3, DISCONNECT: 4, RCVBUF: 5, SNDBUF: 6, TTL: 7, MULTICAST_TTL: 8, MULTICAST_LOOP: 9, BROADCAST: 10,
	JOIN: 11, LEAVE: 12, JOIN_SOURCE: 13, LEAVE_SOURCE: 14, MULTICAST_IF: 15,
} as const;
/** The longest a datagram's length field can say: the kernel refuses more before anything else. */
const DGRAM_MAX = 65535;
/** Bytes of a datagram in one frame. */
const PART = 60000;
/** What the program may have waiting on its way here; the socket's buffer in the guest's kernel holds the rest, and drops what is too much. */
const GRANT = 256 * 1024;
/** What a datagram takes of it besides its bytes (kwcmd.c DGRAM_COST). */
const COST = 64;
/** libuv's names of what a file descriptor can be, in the order of UDPFD's answer. */
const FD_TYPES = ["TCP", "TTY", "UDP", "FILE", "PIPE", "UNKNOWN", "INVALID"];

export function createUdpBinding(d: ModuleDeps) {
	const { Buffer } = d.builtin("buffer") as typeof import("node:buffer");
	const { AsyncResource } = d.builtin("async_hooks") as typeof import("node:async_hooks");
	const platformUv = d.lib.internalBinding("uv") as Record<string, number>;
	/** 0, or an errno of the guest's as the platform's libuv has it: Node's errors are made with the platform's names for them. */
	const uv = (errno: number): number => {
		const name = ERRNAMES[errno]?.[0];
		return (name && platformUv[`UV_${name}`]) || -errno || 0;
	};

	let svc: Svc | undefined;
	const service = (): Svc => {
		if (!svc) {
			const s = d.svc();
			if (s.call(FSOP.UDPFD, new Args().u32(0).u32(0)).errno === E.ENOSYS)
				throw Object.assign(new Error("Node's 'dgram' module needs a newer guest: its kwcmd has no datagram sockets: update the base image"), { code: "ERR_UNSUPPORTED_BUILTIN" });
			svc = s;
		}
		return svc;
	};
	const toJs = (a: Addr) => ({ address: a.address, family: a.family === 6 ? "IPv6" : "IPv4", port: a.port });

	class SendWrap {
		declare oncomplete: ((status: number, sent: number) => void) | undefined;
	}

	class UDP implements ChanHandler {
		declare onmessage: ((nread: number, handle: UDP, data?: Uint8Array, rinfo?: object) => void) | undefined;
		#svc = service();
		#id: number;
		#async = new AsyncResource("UDPWRAP", { requireManualDestroy: true });
		/** The guest has heard of the channel. */
		#used = false;
		#closed = false;
		#connected = false;
		#ref = true;
		#held = false;
		#receiving = false;
		#granted = false;
		#taken = 0;
		/** Another process has the socket too: one datagram at a time, or the guest would take here what is meant to be shared. */
		#shared = false;
		#parts: Uint8Array[] = [];
		/** Received while the program was not receiving. */
		#waiting: Array<() => void> = [];
		/** Sent, and not done yet: the guest tells in this order. */
		#sends: Array<{ req: SendWrap; size: number; async: InstanceType<typeof AsyncResource> | undefined }> = [];
		#sendSize = 0;

		/** `channel`: of a socket another process sent (EV.HANDLE). */
		constructor(channel?: number) {
			this.#id = channel ?? this.#svc.alloc(this);
			track(this);
			if (channel === undefined) return;
			this.#svc.adopt(channel, this);
			this.#shared = true;
			this.#connected = !this.#ctl(CTL.PEERNAME).errno;
		}
		/** The channel, to send its socket to another process. */
		get id(): number { return this.#closed ? 0 : this.#id; }
		#call(op: number, a: Args) {
			if (this.#closed) return { errno: E.EBADF, data: new Uint8Array() };
			this.#used = true;
			return this.#svc.call(op, a);
		}
		#ctl(what: number, more?: (a: Args) => void) {
			const a = new Args().u32(this.#id).u8(what);
			more?.(a);
			return this.#call(FSOP.UDPCTL, a);
		}
		#bind(family: 4 | 6, address: string, port: number, flags: number): number {
			return uv(this.#call(FSOP.UDPBIND, putAddr(new Args().u32(this.#id).u32(flags), family, address, port)).errno);
		}
		#connect(family: 4 | 6, address: string, port: number): number {
			if (this.#connected) return uv(E.EISCONN);
			const { errno } = this.#ctl(CTL.CONNECT, (a) => putAddr(a, family, address, port));
			this.#connected = !errno;
			return uv(errno);
		}
		#send(family: 4 | 6, args: [req: SendWrap, list: ArrayBufferView[], count: number, ...rest: any[]]): number {
			const [req, list] = args;
			// (req, list, count, port, address, hasCallback), or without an address
			const to = args.length === 6;
			const callback = !!args[args.length - 1];
			if (this.#closed) return uv(E.EBADF);
			if (to === this.#connected) return uv(to ? E.EISCONN : E.EDESTADDRREQ);
			const size = list.reduce((n, b) => n + b.byteLength, 0);
			if (size > DGRAM_MAX) return uv(E.EMSGSIZE);
			let bytes = list.map((b) => new Uint8Array(b.buffer, b.byteOffset, b.byteLength));
			if (size > PART) {
				const all = new Uint8Array(size);
				let at = 0;
				for (const b of bytes) {
					all.set(b, at);
					at += b.length;
				}
				this.#svc.request(this.#id, SVCOP.SEND, new Args().u8(family).bytes(all.subarray(0, PART)));
				bytes = [all.subarray(PART)];
			}
			const a = new Args().u8(0);
			if (to) putAddr(a, family, args[4], args[3]);
			else a.u8(0).u32(0).str("");
			for (const b of bytes) a.bytes(b);
			this.#used = true;
			this.#svc.request(this.#id, SVCOP.SEND, a);
			this.#sends.push({ req, size, async: callback ? new AsyncResource("UDPSENDWRAP") : undefined });
			this.#sendSize += size;
			d.hold(1);
			return 0;
		}
		#member(what: number, group: string, iface: string | null | undefined, source?: string): number {
			return uv(this.#ctl(what, (a) => {
				a.u8(iface == null ? 0 : 1).str(text(group)).str(text(iface ?? ""));
				if (source !== undefined) a.str(text(source));
			}).errno);
		}
		#name(what: number, out: object): number {
			const { errno, data } = this.#ctl(what);
			if (!errno) Object.assign(out, toJs(readAddr(data, 0)[0]));
			return uv(errno);
		}
		#hold(): void {
			const on = this.#receiving && this.#ref && !this.#closed;
			if (on !== this.#held) d.hold(on ? 1 : -1);
			this.#held = on;
		}

		event(kind: number, p: Uint8Array): void {
			if (kind === EV.SENT) {
				const s = this.#sends.shift()!;
				this.#sendSize -= s.size;
				if (this.#closed && !this.#sends.length) this.#svc.forget(this.#id);
				d.hold(-1);
				s.async?.runInAsyncScope(() => s.req.oncomplete?.(uv(i32(p)), s.size));
				return;
			}
			if (this.#closed) return;
			if (kind === EV.DGRAMERR) this.#deliver(() => this.onmessage?.(uv(i32(p)), this));
			else if (kind === EV.DGRAM) {
				if (p[0]) return void this.#parts.push(p.subarray(1));
				const [from, at] = readAddr(p, 1);
				const all = [...this.#parts.splice(0), p.subarray(at)];
				const size = all.reduce((n, b) => n + b.length, 0);
				// In memory of its own, as Node's: a program may look at message.buffer.
				const data = Buffer.from(new ArrayBuffer(size));
				let o = 0;
				for (const b of all) {
					data.set(b, o);
					o += b.length;
				}
				this.#deliver(() => {
					if (this.#shared) {
						this.#granted = false;
						this.#taken = size + COST;
						this.onmessage?.(size, this, data, toJs(from));
						if (this.#receiving) this.#grant();
						return;
					}
					this.#taken += size + COST;
					if (this.#taken >= GRANT / 2) {
						this.#svc.request(this.#id, SVCOP.RECV, new Args().u32(this.#taken));
						this.#taken = 0;
					}
					this.onmessage?.(size, this, data, toJs(from));
				});
			}
		}
		#grant(): void {
			if (this.#granted || this.#closed) return;
			this.#granted = this.#used = true;
			this.#svc.request(this.#id, SVCOP.RECV, new Args().u32(this.#shared ? this.#taken || 1 : GRANT));
		}
		#deliver(message: () => void): void {
			if (this.#receiving) this.#async.runInAsyncScope(message);
			else this.#waiting.push(message);
		}

		// -- what lib/dgram.js calls --------------------------------------------------
		bind(address: string, port: number, flags: number): number { return this.#bind(4, address, port, flags); }
		bind6(address: string, port: number, flags: number): number { return this.#bind(6, address, port, flags); }
		connect(address: string, port: number): number { return this.#connect(4, address, port); }
		connect6(address: string, port: number): number { return this.#connect(6, address, port); }
		send(...args: [SendWrap, ArrayBufferView[], number, ...any[]]): number { return this.#send(4, args); }
		send6(...args: [SendWrap, ArrayBufferView[], number, ...any[]]): number { return this.#send(6, args); }
		/** Take over a datagram socket the guest process has open. */
		open(fd: number): number {
			const { errno } = this.#call(FSOP.UDPFD, new Args().u32(this.#id).u32(fd));
			if (!errno) this.#connected = !this.#ctl(CTL.PEERNAME).errno;
			return uv(errno);
		}
		disconnect(): number {
			if (!this.#connected) return uv(E.ENOTCONN);
			const { errno } = this.#ctl(CTL.DISCONNECT);
			if (!errno) this.#connected = false;
			return uv(errno);
		}
		getsockname(out: object): number { return this.#name(CTL.SOCKNAME, out); }
		getpeername(out: object): number { return this.#name(CTL.PEERNAME, out); }
		addMembership(group: string, iface?: string): number { return this.#member(CTL.JOIN, group, iface); }
		dropMembership(group: string, iface?: string): number { return this.#member(CTL.LEAVE, group, iface); }
		addSourceSpecificMembership(source: string, group: string, iface?: string): number { return this.#member(CTL.JOIN_SOURCE, group, iface, source); }
		dropSourceSpecificMembership(source: string, group: string, iface?: string): number { return this.#member(CTL.LEAVE_SOURCE, group, iface, source); }
		setMulticastInterface(iface: string): number { return uv(this.#ctl(CTL.MULTICAST_IF, (a) => a.str(text(iface))).errno); }
		#option(what: number, value: number, min = -Infinity, max = Infinity): number {
			const v = value | 0;
			return uv(v < min || v > max ? E.EINVAL : this.#ctl(what, (a) => a.u32(v)).errno);
		}
		setTTL(ttl: number): number { return this.#option(CTL.TTL, ttl, 1, 255); }
		setMulticastTTL(ttl: number): number { return this.#option(CTL.MULTICAST_TTL, ttl, 0, 255); }
		setMulticastLoopback(on: number): number { return this.#option(CTL.MULTICAST_LOOP, on); }
		setBroadcast(on: number): number { return this.#option(CTL.BROADCAST, on); }
		/** The size of a buffer (set to `size`, but for 0); undefined with the error in `ctx`. */
		bufferSize(size: number, receive: boolean, ctx: Record<string, unknown>): number | undefined {
			const { errno, data } = size > 0x7fffffff ? { errno: E.EINVAL, data: undefined } : this.#ctl(receive ? CTL.RCVBUF : CTL.SNDBUF, (a) => a.u32(size));
			if (!errno) return i32(data!);
			const [code, message] = ERRNAMES[errno] ?? [`E${errno}`, `error ${errno}`];
			Object.assign(ctx, { errno: uv(errno), code, message, syscall: receive ? "uv_recv_buffer_size" : "uv_send_buffer_size" });
			return undefined;
		}
		getSendQueueSize(): number { return this.#sendSize; }
		getSendQueueCount(): number { return this.#sends.length; }
		recvStart(): number {
			if (this.#closed || this.#receiving) return 0;
			this.#receiving = true;
			this.#hold();
			this.#grant();
			if (this.#waiting.length) d.process.nextTick(() => {
				while (this.#receiving && this.#waiting.length) this.#deliver(this.#waiting.shift()!);
			});
			return 0;
		}
		recvStop(): number {
			this.#receiving = false;
			this.#hold();
			return 0;
		}

		// -- of every handle ------------------------------------------------------------
		/** The guest process's file descriptor. */
		get fd(): number {
			const { errno, data } = this.#ctl(CTL.FD);
			return errno ? uv(errno) : i32(data);
		}
		getAsyncId(): number { return this.#async.asyncId(); }
		ref(): void {
			this.#ref = true;
			this.#hold();
		}
		unref(): void {
			this.#ref = false;
			this.#hold();
		}
		readonly resource = "UDPWrap";
		hasRef(): boolean { return this.#ref && !this.#closed; }
		close(cb?: () => void): void {
			if (this.#closed) return;
			this.#closed = true;
			untrack(this);
			this.#receiving = false;
			this.#waiting = [];
			this.#hold();
			if (this.#used) this.#svc.free(this.#id);
			// The guest still tells of what was sent before.
			if (this.#sends.length) this.#svc.adopt(this.#id, this);
			else this.#svc.forget(this.#id);
			this.#async.emitDestroy();
			if (cb) d.process.nextTick(cb);
		}
	}

	return {
		binding: { UDP, SendWrap, constants: { UV_UDP_IPV6ONLY: 1, UV_UDP_REUSEPORT: 8 } },
		/** internal/util's, of the guest process's file descriptors. */
		guessHandleType(fd: number): string {
			const { errno, data } = service().call(FSOP.UDPFD, new Args().u32(0).u32(fd));
			return FD_TYPES[errno ? 5 : data[0]!]!;
		},
	};
}

/** An address or name for the guest to read; one longer than any can be is none, cut or not. */
const text = (v: string): string => String(v).slice(0, 256);
const putAddr = (a: Args, family: 4 | 6, address: string, port: number): Args => a.u8(family).u32(port).str(text(address));

/** os.networkInterfaces() of the guest. */
export function guestInterfaces(bridge: Bridge): NodeJS.Dict<import("node:os").NetworkInterfaceInfo[]> {
	const out: Record<string, any[]> = {};
	const { errno, data } = bridge.sync(FSOP.IFADDRS, new Uint8Array());
	// An older guest cannot tell; this one it has.
	if (errno) return { lo: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: true, cidr: "127.0.0.1/8" }] };
	for (let o = 0; o < data.length;) {
		const n = data[o]!;
		const name = new TextDecoder().decode(data.subarray(o + 1, o + 1 + n));
		o += 1 + n;
		const internal = !!data[o];
		const mac = [...data.subarray(o + 1, o + 7)].map((b) => b.toString(16).padStart(2, "0")).join(":");
		const scopeid = i32(data, o + 7);
		const [address, at] = readAddr(data, o + 11);
		const [mask, end] = readAddr(data, at);
		o = end;
		const v6 = address.family === 6;
		(out[name] ??= []).push({
			address: address.address, netmask: mask.address, family: v6 ? "IPv6" : "IPv4", mac, internal,
			cidr: `${address.address}/${prefix(mask.address, v6)}`, ...(v6 ? { scopeid } : {}),
		});
	}
	return out;
}

/** The bits set in a netmask. */
function prefix(mask: string, v6: boolean): number {
	const bits = (n: number) => n.toString(2).replaceAll("0", "").length;
	return mask.split(v6 ? ":" : ".").reduce((n, part) => n + bits(Number.parseInt(part || "0", v6 ? 16 : 10)), 0);
}
