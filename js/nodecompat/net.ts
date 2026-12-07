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
	addAbortSignal(signal: AbortSignal, stream: any): void;
	isTlsSocket(o: unknown): boolean;
	/** The program's process.emitWarning. */
	warn(message: string, type: string): void;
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
		#dispatched = 0;
		#signal: AbortSignal | undefined;
		timeout: number | undefined = undefined;
		autoSelectFamilyAttempted = false;
		server: any;
		_host: string | null = null;
		/** @internal when the socket is part of a server */
		_server: any = null;
		declare _kwHandle: unknown;
		_peerClosed = false;

		constructor(options: any = {}) {
			const hwm = options.highWaterMark ?? 64 * 1024;
			super({ allowHalfOpen: !!options.allowHalfOpen, emitClose: false, readableHighWaterMark: options.readableHighWaterMark ?? hwm, writableHighWaterMark: options.writableHighWaterMark ?? hwm, autoDestroy: true });
			this.allowHalfOpen = !!options.allowHalfOpen;
			this.on("end", onReadableStreamEnd);
			if (options.signal) this.#abortOn(options.signal);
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

		// A libuv stream keeps the loop alive while it reads or writes: after the peer's end, and with
		// everything written out, an open socket does not.
		#abortOn(signal: AbortSignal): void {
			if (this.#signal === signal) return;
			this.#signal = signal;
			// An aborted one fails the socket after the caller could listen, as in Node.
			if (signal.aborted) process.nextTick(() => d.addAbortSignal(signal, this));
			else d.addAbortSignal(signal, this);
		}
		#release(): void {
			if (this.#connected && this.#pump?.ended && !this.writableLength && !this.#pipe?.inflight) this.#unhold();
		}

		connect(...args: any[]): this {
			// net.connect() hands over [options, callback], as Node's does.
			if (args.length === 1 && Array.isArray(args[0])) args = args[0].filter((a: unknown) => a);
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
			if (options.signal) this.#abortOn(options.signal);
			this.#id = svc.alloc(this);
			this.#setup();
			this.#hold();
			const id = this.#id;
			const live = () => !this.destroyed && this.#id === id;
			const args2 = { kind, host, port, path: options.path || undefined };
			if (kind === 0 && typeof options.lookup === "function" && !isIP(host)) {
				// The caller's own resolver, as Node calls it.
				options.lookup(host, { family: options.family || 0, hints: options.hints || 0, all: false }, (err: Error | null, address: string, family: number) => {
					this.emit("lookup", err, address, family, host);
					if (!live()) return;
					if (err) return void process.nextTick(() => this.destroy(err));
					args2.host = address;
					svc.connect(id, kind, address, port);
				});
			} else {
				process.nextTick(() => {
					if (live()) svc.connect(id, kind, host, port);
				});
			}
			this._connectArgs = args2;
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
					// An idle socket of an http agent must not be sent anything: its guard (lib/_http_agent.js) is
					// installed as the handle's reader, which here is this.
					if ((this._kwHandle as any)?.onread?.name === "freeSocketOnReadGuard") return void this.destroy();
					this.#pump?.data(p.subarray(1));
					break;
				case EV.EOF:
					this.#pump?.end();
					this.#release();
					break;
				case EV.STREAMERR: {
					const err = errnoError(i32(p, 1), p[0] === 0 ? "read" : "write");
					this.#pipe?.broken();
					this.destroy(err);
					break;
				}
				case EV.WACK:
					this.#pipe?.acked(u32(p));
					this.#release();
					break;
			}
		}

		override _read(): void {
			// Not before the connection is there: the guest would drop the request for data, and the one at
			// CONNECTED would think it made. (A "data" listener added before connect() reads early.)
			if (this.#connected) this.#pump?.want();
		}
		override _write(chunk: Uint8Array, _enc: string, cb: (e?: Error | null) => void): void {
			if (!this.#connected) {
				this.#writeWait = () => this._write(chunk, _enc, cb);
				return;
			}
			this.#touch();
			// Nothing to send (an odd number of hex digits can make an empty chunk).
			if (!chunk.length) return void process.nextTick(cb);
			this.#dispatched += chunk.length;
			this.#hold();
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
			// Not before what is queued now has run (a request's "end"): libuv closes handles in a later phase.
			setImmediate(() => {
				this.emit("close", this.#hadError);
				srv?._connectionClosed(this);
			});
		}

		#touch(): void {
			if (!this.timeout) return;
			if (this.#timer) clearTimeout(this.#timer);
			this.#timer = setTimeout(() => this.emit("timeout"), this.timeout);
			// As Node's socket timers: they keep nothing alive.
			this.#timer.unref?.();
		}
		setTimeout(ms: number, cb?: () => void): this {
			if (ms > 2147483647) {
				d.warn(`${ms} does not fit into a 32-bit signed integer.\nTimer duration was truncated to 2147483647.`, "TimeoutOverflowWarning");
				ms = 2147483647;
			}
			if (cb) {
				if (ms === 0) this.removeListener("timeout", cb);
				else this.once("timeout", cb);
			}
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
		/** Handed to the socket, sent or not (as Node counts). */
		get bytesWritten(): number { return this.#connected ? this.#dispatched + ((this as any).writableBuffer?.reduce((n: number, c: any) => n + Buf.byteLength(c.chunk, c.encoding === "buffer" ? undefined : c.encoding), 0) ?? 0) : this.writableLength; }
		get pending(): boolean { return !this.#connected; }
		resetAndDestroy(): this { this.destroy(); return this; }
		/** End, and close once what is written is out (lib/net.js): http does this to a connection it will not reuse. */
		destroySoon(): void {
			if (this.writable) this.end();
			if (this.writableFinished) this.destroy();
			else this.once("finish", this.destroy);
		}
		_unrefTimer(): void { this.#touch(); }
		_onTimeout(): void { this.emit("timeout"); }
		/** @internal What Node's own http touches of a socket's libuv handle. Reading is the stream's here, so starting and
		 * stopping it only keeps the flag. hasPendingRead() sees only what has reached this side. */
		set _handle(h: unknown) {
			this._kwHandle = h;
		}
		get _handle(): unknown {
			if (!this.#id) return this._kwHandle ?? null;
			return this._kwHandle ??= { reading: false, readStart: () => 0, readStop: () => 0, getAsyncId: () => undefined, hasPendingRead: () => this.readableLength > 0 };
		}
		get [Symbol.toStringTag](): string { return "Socket"; }
	}

	// As lib/net.js: after the peer's end, a socket without allowHalfOpen takes no write once it has ended
	// itself (the stream ends it, after the program's own "end" listeners).
	function onReadableStreamEnd(this: any): void {
		if (!this.allowHalfOpen) this.write = writeAfterFIN;
	}
	function writeAfterFIN(this: any, chunk: any, encoding?: any, cb?: any): boolean {
		if (!this.writableEnded) return (Duplex.prototype.write as any).call(this, chunk, encoding, cb);
		if (typeof encoding === "function") cb = encoding;
		const err = Object.assign(new Error("This socket has been ended by the other party"), { code: "EPIPE" });
		if (typeof cb === "function") process.nextTick(cb, err);
		this.destroy(err);
		return false;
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
		declare _kw_wait: boolean;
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
		declare noDelay: boolean;
		declare keepAlive: boolean;
		declare highWaterMark: number;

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
			this.noDelay = !!options?.noDelay;
			this.keepAlive = !!options?.keepAlive;
			this.highWaterMark = options?.highWaterMark ?? 64 * 1024;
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
			// "listening" (or the error) comes even to a server unref'd at once, as in Node.
			this._kw_pending(true);
			svc.listen(this._kw_id, kind, host, port, options.backlog ?? 511);
			return this;
		}
		_kw_pending(on: boolean): void {
			if (on === !!this._kw_wait) return;
			this._kw_wait = on;
			d.hold(on ? 1 : -1);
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
			if (kind === EV.LISTENING || kind === EV.LISTENERR) this._kw_pending(false);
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
				const s = new Socket({ allowHalfOpen: this.allowHalfOpen, highWaterMark: this.highWaterMark });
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
				this._kw_pending(false);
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
		const [options, cb] = normalizeArgs([...args]);
		const s = new Socket(options);
		return s.connect([options, cb ?? null]);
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

	// A tls.TLSSocket is a net.Socket to programs; it is the platform's, over one of these (tls.ts).
	Object.defineProperty(Socket, Symbol.hasInstance, {
		value(this: any, o: any) {
			return Function.prototype[Symbol.hasInstance].call(this, o) || (this === Socket && !!o && d.isTlsSocket(o));
		},
	});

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
