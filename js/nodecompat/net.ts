// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Node's `net` in the guest's network namespace: connect, listen and
// accept are done by the guest's kwcmd (svc.ts), so a server here is
// reachable by the guest's other processes (curl localhost:3000) and a
// client's names are the guest's. Streams of bytes over the kwcmd
// connection, with credit for input and acknowledgements for output.

import { ERRNAMES, EV, errnoError, i32, Pipe, Pump, readAddr, u32, type Addr, type ChanHandler, type Svc } from "./svc.ts";

export interface NetDeps {
	svc: Svc;
	hold(d: number): void;
	Buffer: typeof Buffer;
	EventEmitter: typeof import("node:events").EventEmitter;
	Duplex: typeof import("node:stream").Duplex;
	/** The platform's net, for the parts that touch nothing (isIP, BlockList, SocketAddress). */
	host: typeof import("node:net");
	AsyncResource?: unknown;
}

const argErr = (code: string, msg: string, C: ErrorConstructor = TypeError) => Object.assign(new C(msg), { code });
const GAI: Record<number, string> = { 1001: "EAI_BADFLAGS", 1002: "ENOTFOUND", 1003: "EAI_AGAIN", 1004: "EAI_FAIL", 1006: "EAI_FAMILY", 1008: "EAI_SERVICE", 1010: "EAI_MEMORY" };

export function createNet(d: NetDeps) {
	const { svc, Buffer: Buf, EventEmitter, Duplex } = d;
	const { isIP, isIPv4, isIPv6 } = d.host;

	function normPort(p: unknown): number {
		if (typeof p === "string" && /^\d+$/.test(p)) p = Number(p);
		if (typeof p !== "number" || !Number.isInteger(p) || p < 0 || p > 65535)
			throw argErr("ERR_SOCKET_BAD_PORT", `Port should be >= 0 and < 65536. Received ${typeof p === "string" ? `type string ('${p}')` : p === null ? "null" : typeof p === "number" ? `type number (${p})` : `type ${typeof p} (${String(p)})`}.`, RangeError);
		return p;
	}

	function connError(errno: number, host: string, port: number | undefined, path?: string) {
		if (errno >= 1000) {
			const code = GAI[errno] ?? "EAI_FAIL";
			return Object.assign(new Error(`getaddrinfo ${code} ${host}`), { errno: -errno, code, syscall: "getaddrinfo", hostname: host });
		}
		if (path !== undefined) return errnoError(errno, "connect", { path } as any);
		return errnoError(errno, "connect", { address: host, port: port! });
	}

	// -- Socket -----------------------------------------------------------------
	class Socket extends Duplex implements ChanHandler {
		#id = 0;
		#pump: Pump | undefined;
		#pipe: Pipe | undefined;
		#connected = false;
		#held = false;
		#refd = true;
		#timer: ReturnType<typeof setTimeout> | undefined;
		#addr: { local?: Addr; remote?: Addr } = {};
		#writeWait: (() => void) | undefined;
		#hadError = false;
		#closed = false;
		connecting = false;
		override allowHalfOpen: boolean;
		bytesRead = 0;
		bytesWritten = 0;
		timeout: number | undefined = undefined;
		autoSelectFamilyAttempted = false;
		server: any;
		_host: string | null = null;
		/** @internal when the socket is part of a server */
		_server: any = null;
		declare _kwHandle: unknown;
		_peerClosed = false;

		constructor(options: any = {}) {
			super({ allowHalfOpen: !!options.allowHalfOpen, emitClose: false, readableHighWaterMark: 64 * 1024, writableHighWaterMark: 64 * 1024, autoDestroy: true });
			this.allowHalfOpen = !!options.allowHalfOpen;
			if (options.timeout) this.setTimeout(options.timeout);
			if (options.fd !== undefined) throw argErr("ERR_NOT_SUPPORTED", "net.Socket: wrapping a file descriptor is not supported");
		}

		/** @internal accepted by a listener */
		_attach(id: number, local: Addr, remote: Addr): void {
			this.#id = id;
			this.#addr = { local, remote };
			this.#setup();
			this.#connected = true;
			this.#hold();
			this.read(0);
		}
		#setup(): void {
			const pump = new Pump(svc, this.#id, 0, (data) => {
				if (!data) {
					// As Node's onStreamRead: an end nobody reads yet still ends the stream.
					this.push(null);
					this.read(0);
					return false;
				}
				this.bytesRead += data.length;
				this.#touch();
				return this.push(Buf.from(data.buffer, data.byteOffset, data.length));
			});
			this.#pump = pump;
			this.#pipe = new Pipe(svc, this.#id, 0);
		}
		#hold(): void {
			if (!this.#held) {
				this.#held = true;
				if (this.#refd) d.hold(1);
			}
		}
		#unhold(): void {
			if (this.#held) {
				this.#held = false;
				if (this.#refd) d.hold(-1);
			}
		}

		connect(...args: any[]): this {
			let [options, cb] = normalizeArgs(args);
			if (cb) this.once("connect", cb);
			if (this.destroyed) throw Object.assign(new Error("Socket is destroyed"), { code: "ERR_SOCKET_CLOSED" });
			if (this.#id) throw Object.assign(new Error("Socket is already connected"), { code: "ERR_SOCKET_CONNECTING" });
			this.connecting = true;
			let kind: 0 | 1 = 0, host = "", port = 0;
			if (options.path) { // null or "" is no path, as in Node (its http agent passes path: null)
				kind = 1;
				host = String(options.path);
			} else {
				port = normPort(options.port);
				host = options.host ? String(options.host) : "localhost";
				this._host = host;
				if (options.family === 6 && isIPv4(host)) host = `::ffff:${host}`;
			}
			if (options.timeout) this.setTimeout(options.timeout);
			this.#id = svc.alloc(this);
			this.#setup();
			this.#hold();
			const id = this.#id;
			process.nextTick(() => {
				if (!this.destroyed && this.#id === id) svc.connect(id, kind, host, port);
			});
			this._connectArgs = { kind, host, port, path: options.path || undefined };
			return this;
		}
		_connectArgs: { kind: number; host: string; port: number; path?: string } | undefined;

		event(kind: number, p: Uint8Array): void {
			switch (kind) {
				case EV.CONNECTED: {
					const [local, o] = readAddr(p, 0);
					const [remote] = readAddr(p, o);
					this.#addr = { local, remote };
					this.#connected = true;
					this.connecting = false;
					this.emit("connect");
					this.emit("ready");
					this.#pump?.want();
					this.#touch();
					const w = this.#writeWait;
					this.#writeWait = undefined;
					w?.();
					break;
				}
				case EV.CONNERR: {
					const a = this._connectArgs!;
					const err = connError(i32(p), a.host, a.port, a.path);
					this.connecting = false;
					this.destroy(err);
					break;
				}
				case EV.DATA:
					this.#pump?.data(p.subarray(1));
					break;
				case EV.EOF:
					this.#pump?.end();
					break;
				case EV.STREAMERR: {
					const err = errnoError(i32(p, 1), p[0] === 0 ? "read" : "write");
					this.#pipe?.broken();
					this.destroy(err);
					break;
				}
				case EV.WACK:
					this.bytesWritten += u32(p);
					this.#pipe?.acked(u32(p));
					break;
			}
		}

		override _read(): void {
			this.#pump?.want();
		}
		override _write(chunk: Uint8Array, _enc: string, cb: (e?: Error | null) => void): void {
			if (!this.#connected) {
				this.#writeWait = () => this._write(chunk, _enc, cb);
				return;
			}
			this.#touch();
			this.#pipe!.write(chunk, () => cb());
		}
		override _writev(chunks: Array<{ chunk: Uint8Array }>, cb: (e?: Error | null) => void): void {
			this._write(Buf.concat(chunks.map((c) => c.chunk)), "buffer", cb);
		}
		override _final(cb: (e?: Error | null) => void): void {
			const fin = () => {
				if (this.#connected && !this.#closed) this.#pipe?.eof();
				cb();
			};
			if (!this.#connected && this.connecting) this.#writeWait = fin;
			else fin();
		}
		override _destroy(err: Error | null, cb: (e?: Error | null) => void): void {
			if (this.#closed) return cb(err);
			this.#closed = true;
			this.#hadError = !!err;
			if (this.#timer) clearTimeout(this.#timer);
			if (this.#id) svc.free(this.#id);
			this.#unhold();
			this.#pipe?.broken();
			this.#writeWait = undefined;
			const srv = this._server;
			cb(err);
			process.nextTick(() => {
				this.emit("close", this.#hadError);
				srv?._connectionClosed(this);
			});
		}

		#touch(): void {
			if (!this.timeout) return;
			if (this.#timer) clearTimeout(this.#timer);
			this.#timer = setTimeout(() => this.emit("timeout"), this.timeout);
			if (!this.#refd) this.#timer.unref?.();
		}
		setTimeout(ms: number, cb?: () => void): this {
			if (cb) this.once("timeout", cb);
			this.timeout = ms || undefined;
			if (this.#timer) clearTimeout(this.#timer);
			this.#timer = undefined;
			if (ms) this.#touch();
			return this;
		}
		setNoDelay(): this { return this; }
		setKeepAlive(): this { return this; }
		override setEncoding(enc: BufferEncoding): this {
			super.setEncoding(enc);
			return this;
		}
		ref(): this {
			if (!this.#refd) {
				this.#refd = true;
				if (this.#held) d.hold(1);
			}
			return this;
		}
		unref(): this {
			if (this.#refd) {
				this.#refd = false;
				if (this.#held) d.hold(-1);
			}
			return this;
		}
		address(): { address: string; family: string; port: number } | Record<string, never> {
			const l = this.#addr.local;
			return l ? { address: l.address, family: l.family === 6 ? "IPv6" : "IPv4", port: l.port } : {};
		}
		get remoteAddress(): string | undefined { return this.#addr.remote?.address || undefined; }
		get remotePort(): number | undefined { return this.#addr.remote?.family ? this.#addr.remote.port : undefined; }
		get remoteFamily(): string | undefined { const f = this.#addr.remote?.family; return f ? (f === 6 ? "IPv6" : "IPv4") : undefined; }
		get localAddress(): string | undefined { return this.#addr.local?.address || undefined; }
		get localPort(): number | undefined { return this.#addr.local?.family ? this.#addr.local.port : undefined; }
		get localFamily(): string | undefined { const f = this.#addr.local?.family; return f ? (f === 6 ? "IPv6" : "IPv4") : undefined; }
		get readyState(): string { return this.connecting ? "opening" : this.readable && this.writable ? "open" : this.readable ? "readOnly" : this.writable ? "writeOnly" : "closed"; }
		get bufferSize(): number { return this.writableLength; }
		get bytesWrittenTotal(): number { return this.bytesWritten; }
		get pending(): boolean { return !this.#connected; }
		resetAndDestroy(): this { this.destroy(); return this; }
		/** @internal What Node's own http touches of a socket's libuv handle. Reading is the stream's here, so starting and
		 * stopping it only keeps the flag; hasPendingRead() lets the agent drop an idle socket that was sent data. */
		get _handle(): unknown {
			if (!this.#id) return null;
			return this._kwHandle ??= { reading: false, readStart: () => 0, readStop: () => 0, getAsyncId: () => undefined, hasPendingRead: () => this.readableLength > 0 };
		}
		get [Symbol.toStringTag](): string { return "Socket"; }
	}

	function normalizeArgs(args: any[]): [any, (() => void) | undefined] {
		let cb: any;
		if (typeof args[args.length - 1] === "function") cb = args.pop();
		const a0 = args[0];
		let options: any = {};
		if (a0 && typeof a0 === "object") options = { ...a0 };
		else if (typeof a0 === "string" && !/^\d+$/.test(a0) && (args.length === 1 || typeof args[1] === "function" || args[1] === undefined)) options = { path: a0 };
		else {
			options.port = a0;
			if (typeof args[1] === "string") options.host = args[1];
		}
		return [options, cb];
	}

	// -- Server ------------------------------------------------------------------
	class ServerImpl extends EventEmitter implements ChanHandler {
		declare _kw_id: number;
		declare _kw_held: boolean;
		declare _kw_refd: boolean;
		declare _kw_addr: Addr | undefined;
		declare _kw_conns: Set<Socket>;
		declare _kw_closing: (() => void) | undefined;
		declare listening: boolean;
		declare maxConnections: number | undefined;
		declare allowHalfOpen: boolean;
		declare pauseOnConnect: boolean;
		declare _connectionKey: string;
		declare _listenArgs: any;

		_init(options?: any, listener?: (s: Socket) => void): void {
			if (typeof options === "function") {
				listener = options;
				options = {};
			}
			Object.assign(this, { _kw_id: 0, _kw_held: false, _kw_refd: true, _kw_addr: undefined, _kw_conns: new Set(), _kw_closing: undefined });
			this.listening = false;
			this.maxConnections = undefined;
			this._connectionKey = "";
			this.allowHalfOpen = !!options?.allowHalfOpen;
			this.pauseOnConnect = !!options?.pauseOnConnect;
			if (listener) this.on("connection", listener);
		}

		listen(...args: any[]): this {
			if (this._kw_id) throw Object.assign(new Error("Listen method has been called more than once without closing."), { code: "ERR_SERVER_ALREADY_LISTEN" });
			let cb: any;
			if (typeof args[args.length - 1] === "function") cb = args.pop();
			let [options] = normalizeArgs(args.length ? args : [{}]);
			if (args[0] && typeof args[0] === "object") options = { ...args[0] };
			else if (typeof args[0] === "number" || (typeof args[0] === "string" && /^\d+$/.test(args[0]))) {
				options = { port: args[0] };
				if (typeof args[1] === "string") options.host = args[1];
				const bl = args.find((x, i) => i > 0 && typeof x === "number");
				if (bl !== undefined) options.backlog = bl;
			} else if (typeof args[0] === "string") {
				options = { path: args[0] };
				if (typeof args[1] === "number") options.backlog = args[1];
			} else if (args[0] === undefined || args[0] === null) options = { port: 0 };
			if (options.handle || options.fd !== undefined) throw argErr("ERR_NOT_SUPPORTED", "net: listening on a handle or file descriptor is not supported");
			let kind: 0 | 1 = 0, host = "", port = 0;
			if (options.path) { // null or "" is no path, as in Node (its http agent passes path: null)
				kind = 1;
				host = String(options.path);
			} else {
				port = options.port === undefined ? 0 : normPort(options.port);
				host = options.host ? String(options.host) : "";
			}
			if (cb) this.once("listening", cb);
			this._listenArgs = { kind, host, port };
			this._kw_id = svc.alloc(this);
			this._kw_hold();
			svc.listen(this._kw_id, kind, host, port, options.backlog ?? 511);
			return this;
		}
		_kw_hold(): void {
			if (!this._kw_held) {
				this._kw_held = true;
				if (this._kw_refd) d.hold(1);
			}
		}
		_kw_unhold(): void {
			if (this._kw_held) {
				this._kw_held = false;
				if (this._kw_refd) d.hold(-1);
			}
		}

		event(kind: number, p: Uint8Array): void {
			if (kind === EV.LISTENING) {
				[this._kw_addr] = readAddr(p, 0);
				this.listening = true;
				this.emit("listening");
			} else if (kind === EV.LISTENERR) {
				const a = this._listenArgs;
				const errno = i32(p);
				const where = a.kind === 1 ? a.host : `${a.host || "::"}:${a.port}`;
				const e = errnoError(errno, "listen", a.kind === 1 ? { address: a.host } : { address: a.host || "::", port: a.port });
				e.message = errno >= 1000 ? `getaddrinfo ${GAI[errno] ?? "EAI_FAIL"} ${a.host}` : `listen ${e.code}: ${ERRNAMES[errno]?.[1] ?? "error"} ${where}`;
				svc.free(this._kw_id);
				this._kw_id = 0;
				this._kw_unhold();
				this.emit("error", e);
			} else if (kind === EV.ACCEPTED) {
				const chan = u32(p, 0);
				const [local, o] = readAddr(p, 4);
				const [remote] = readAddr(p, o);
				const s = new Socket({ allowHalfOpen: this.allowHalfOpen });
				svc.adopt(chan, s);
				s._attach(chan, local, remote);
				if (this.maxConnections !== undefined && this._kw_conns.size >= this.maxConnections) {
					s.destroy();
					this.emit("drop", { localAddress: local.address, localPort: local.port, remoteAddress: remote.address, remotePort: remote.port });
					return;
				}
				s._server = this;
				s.server = this;
				this._kw_conns.add(s);
				if (this.pauseOnConnect) s.pause();
				this.emit("connection", s);
			}
		}
		/** @internal */
		_connectionClosed(s: Socket): void {
			this._kw_conns.delete(s);
			if (!this._kw_conns.size && this._kw_closing) this._kw_finishClose();
		}
		_kw_finishClose(): void {
			const c = this._kw_closing;
			this._kw_closing = undefined;
			process.nextTick(() => {
				c?.();
				this.emit("close");
			});
		}
		close(cb?: (e?: Error) => void): this {
			if (cb) {
				if (!this.listening && !this._kw_id) this.once("close", () => cb(Object.assign(new Error("Server is not running."), { code: "ERR_SERVER_NOT_RUNNING" })));
				else this.once("close", () => cb());
			}
			if (this._kw_id) {
				svc.free(this._kw_id);
				this._kw_id = 0;
				this.listening = false;
				this._kw_unhold();
				this._kw_closing = () => {};
				if (!this._kw_conns.size) this._kw_finishClose();
			} else if (!this._kw_closing) process.nextTick(() => this.emit("close"));
			return this;
		}
		address(): { address: string; family: string; port: number } | string | null {
			const a = this._kw_addr;
			if (!a || !this.listening) return null;
			if (a.family === 0) return a.address;
			return { address: a.address, family: a.family === 6 ? "IPv6" : "IPv4", port: a.port };
		}
		getConnections(cb: (e: Error | null, n: number) => void): this {
			process.nextTick(cb, null, this._kw_conns.size);
			return this;
		}
		ref(): this {
			if (!this._kw_refd) {
				this._kw_refd = true;
				if (this._kw_held) d.hold(1);
			}
			return this;
		}
		unref(): this {
			if (this._kw_refd) {
				this._kw_refd = false;
				if (this._kw_held) d.hold(-1);
			}
			return this;
		}
		[Symbol.asyncDispose](): Promise<void> {
			return new Promise((r) => this.close(() => r()));
		}
		/** @internal for http.Server */
		get _connections(): Set<Socket> { return this._kw_conns; }
	}

	function connect(...args: any[]): Socket {
		const [options] = normalizeArgs([...args]);
		const s = new Socket(options);
		return s.connect(...args);
	}
	// A constructor as Node's, which can also be called on an object that inherits from it (lib/_http_server.js).
	const Server: any = function (this: any, options?: any, listener?: (s: Socket) => void): any {
		if (!(this instanceof Server)) return new Server(options, listener);
		(EventEmitter as any).call(this);
		this._init(options, listener);
	};
	Server.prototype = ServerImpl.prototype;
	Server.prototype.constructor = Server;
	Object.setPrototypeOf(Server, EventEmitter);
	const createServer = (options?: any, listener?: any) => new Server(options, listener);

	let autoSelect = true;
	const mod = {
		Socket, Stream: Socket, Server, connect, createConnection: connect, createServer,
		// lib/_http_agent.js reads the arguments of createConnection() with this one.
		_normalizeArgs: (args: any[]) => normalizeArgs([...args]),
		isIP, isIPv4, isIPv6,
		BlockList: d.host.BlockList, SocketAddress: d.host.SocketAddress,
		getDefaultAutoSelectFamily: () => autoSelect,
		setDefaultAutoSelectFamily: (v: boolean) => { autoSelect = !!v; },
		getDefaultAutoSelectFamilyAttemptTimeout: () => 250,
		setDefaultAutoSelectFamilyAttemptTimeout: () => {},
	};
	return mod;
}
