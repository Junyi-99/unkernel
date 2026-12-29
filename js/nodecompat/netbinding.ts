// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// What Node's lib/net.js and what is built on it (tls, http, child_process,
// cluster) get from C++: internalBinding 'tcp_wrap', 'pipe_wrap' and
// 'stream_wrap' (src/tcp_wrap.cc, pipe_wrap.cc, stream_base.cc over libuv),
// on the guest's sockets. A handle is a channel of kwcmd's (svc.ts), or one of
// a child's three stdio streams. What is synchronous in Node and has a result
// (bind, listen, open, the descriptor) waits for the guest; connecting,
// reading and writing do not.
//
// Native code (TLS, HTTP/2) reads and writes native streams: nativeStream()
// makes one of such a handle.

import { asFromLoop } from "./nativecalls.ts";
import { track, untrack } from "./handles.ts";
import { uvErrno } from "./processbinding.ts";
import { Args } from "./protocol.ts";
import type { ModuleDeps } from "./nodemods.ts";
import { EV, FSOP, i32, readAddr, SVCOP, u32, type Addr, type ChanHandler, type Svc } from "./svc.ts";

const E = { ENOENT: 2, EBADF: 9, EACCES: 13, EINVAL: 22, EPIPE: 32, ENAMETOOLONG: 36, EAFNOSUPPORT: 97, EADDRINUSE: 98, ENOTCONN: 107, ECANCELED: 125 };
const UV_EOF = -4095;
/** The most the guest reads at once (READ_MAX in guest/src/kwcmd.c). */
const CHUNK = 60000;
/** Credit the guest has for reading, renewed when half of it is used. */
const GRANT = 128 * 1024;
/** What may be on its way to the guest before a write counts as waiting: libuv's writes are done when the kernel's buffer took them. */
const WINDOW = 256 * 1024;
/** SOCKOPT's and SETOPT's options (kwcmd.c sock_option()). */
const OPT = { KEEPALIVE: 1, SET_TOS: 2, GET_TOS: 3 } as const;
/** libuv's names of what a file descriptor can be, in the order of UDPFD's answer. */
const FD_TYPES = ["TCP", "TTY", "UDP", "FILE", "PIPE", "UNKNOWN", "INVALID"];

/** What came from the guest and is not with the program yet: bytes (and a socket that came with them), or the status that ends reading. */
interface Incoming {
	data?: Uint8Array;
	handle?: unknown;
	status?: number;
}

export type NetBinding = ReturnType<typeof createNetBinding>;

export function createNetBinding(d: ModuleDeps, require: (id: string) => any, internalBinding: (name: string) => any) {
	const { Buffer: Buf } = d.builtin("buffer") as typeof import("node:buffer");
	const { AsyncResource } = d.builtin("async_hooks") as typeof import("node:async_hooks");
	const { setImmediate } = d.builtin("timers") as typeof import("node:timers");
	const { owner_symbol } = (d.lib.require("internal/async_hooks") as any).symbols as { owner_symbol: symbol };
	const uv = uvErrno(d.lib);
	const { nodeTiming } = (d.builtin("perf_hooks") as typeof import("node:perf_hooks")).performance;
	/**
	 * Which turn the event loop is in. The host's messages come in one as long as
	 * there are any, also the answers to what the program just wrote; libuv asks
	 * the sockets once a turn, so that setImmediate()'s callbacks run in between.
	 */
	const turn = (): number => nodeTiming.uvMetricsInfo.loopCount;
	/** The handles with something for a later turn; what comes meanwhile for others waits behind it, to keep the order. */
	let waiting = 0;
	const providers = (d.lib.internalBinding("async_wrap") as any).Providers as Record<string, number>;
	/** Of an error of a socket: one of getaddrinfo()'s, or a path that is too long, is a bad argument (as in libuv). */
	const uvSocket = (errno: number): number => uv(errno >= 1000 || errno === E.ENAMETOOLONG ? E.EINVAL : errno);
	const { Signal } = d.lib.internalBinding("signal_wrap") as any;
	/** Call back in the last phase of the loop, after all of setImmediate()'s, when handles of the platform's are closed too: one is. */
	const atClosing = (cb: () => void): void => new Signal().close(cb);
	// The platform's own array and request classes: native streams, which the same lib/ code handles, use them too.
	const streams = d.lib.internalBinding("stream_wrap") as any;
	const { WriteWrap, streamBaseState: state, kReadBytesOrError, kArrayBufferOffset, kBytesWritten, kLastWriteWasAsync, kLastWriteErr } = streams;
	type Scope = InstanceType<typeof AsyncResource>;
	let noIPv6: boolean | undefined;
	/** Whether the guest has no IPv6, asked once: a socket of that family fails at once then. */
	const lacksIPv6 = (): boolean => {
		if (noIPv6 !== undefined) return noIPv6;
		const svc = d.svc();
		const id = svc.alloc({ event() {} });
		const { errno } = svc.bind(id, 0, "::", 0, 0);
		if (errno) svc.forget(id);
		else svc.free(id);
		return (noIPv6 = errno === E.EAFNOSUPPORT);
	};

	const nameTo = (a: Addr | undefined, out: Record<string, unknown>): number => {
		if (!a?.family) return uv(E.ENOTCONN);
		out.address = a.address;
		out.family = a.family === 6 ? "IPv6" : "IPv4";
		out.port = a.port;
		return 0;
	};
	/** Callbacks libuv would make one after another, with what the program queued (nextTick) run after each. */
	const inTurn = (calls: Array<() => void>): void => {
		const next = () => {
			if (calls.length > 1) setImmediate(next);
			calls.shift()?.();
		};
		next();
	};

	/** What takes the place of `onread` for a native stream over the handle. */
	interface Reader {
		data(data: Uint8Array): void;
		end(status: number): void;
	}

	class LibuvStreamWrap implements ChanHandler {
		declare isStreamBase: true;
		declare _consumed: true;
		static {
			// lib/ looks for `isStreamBase`; http's server would also let its native parser read from the handle, unless one has already.
			Object.assign(this.prototype, { isStreamBase: true, _consumed: true });
		}
		/** What came: an ArrayBuffer, with its part in streamBaseState; may answer the next buffer of useUserBuffer(). */
		declare onread: ((this: unknown, buffer?: ArrayBufferLike) => Uint8Array | undefined) | undefined;
		declare onconnection: ((this: unknown, status: number, client?: LibuvStreamWrap) => void) | undefined;
		/** A socket sent along with the data onread() gets (IPC). */
		pendingHandle: unknown = null;
		bytesRead = 0;
		bytesWritten = 0;

		/** Its name among the program's handles (handles.ts). */
		readonly resource: string;
		#scope: Scope;
		#provider: string;
		#ipc: boolean;
		/** The channel; 0: none (yet). */
		#id = 0;
		/** One of a child's stdio streams, on the child's channel: 0 is written, 1 and 2 are read. */
		#stdio: number | undefined;
		#onStdioEnd: (() => void) | undefined;
		#fd: number | undefined;
		#local: Addr | undefined;
		#remote: Addr | undefined;
		/** It can be read and written: connected, or a pipe with two ends. */
		#open = false;
		#listening = false;
		#closed = false;
		/** Why bind() failed, which libuv tells only later. */
		#delayed = 0;
		#wanted: { address: string; flags: number } | undefined;
		#ref = true;
		#held = false;
		#connecting: { req: any; scope: Scope } | undefined;
		// reading
		#reading = false;
		#credit = 0;
		#asked = false;
		/** The guest has no more to send. */
		#over = false;
		/** The program knows it. */
		#ended = false;
		#incoming: Incoming[] = [];
		#handle: unknown;
		#scheduled = false;
		/** The turn of the loop in which all there was has been read: more is for the next one. */
		#turn = -1;
		#userBuffer: Uint8Array | undefined;
		#reader: Reader | undefined;
		// writing
		#inflight = 0;
		/** Why the guest cannot write any more. */
		#broken = 0;
		#writes: Array<{ at: number; done(status: number): void }> = [];
		#shutdown: ((status: number) => void) | undefined;

		constructor(provider: string, resource: string, ipc = false) {
			this.resource = resource;
			this.#provider = provider;
			this.#scope = new AsyncResource(provider, { requireManualDestroy: true });
			this.#ipc = ipc;
			track(this);
		}

		/** The channel, to send its socket to another process; 0: none. */
		get id(): number {
			// One whose port was taken is a socket all the same: who gets it finds that the port is not the one asked for.
			if (this.#delayed && !this.#closed) {
				const { address, flags } = this.#wanted!;
				const errno = this.#delayed;
				this.#delayed = 0;
				if (this.bindTo(0, address, 0, flags)) this.#delayed = errno;
			}
			return this.#id;
		}
		#channel(): Svc {
			const svc = d.svc();
			if (!this.#id) this.#id = svc.alloc(this);
			return svc;
		}
		#forget(): void {
			if (this.#id) d.svc().forget(this.#id);
			this.#id = 0;
		}
		/** Take a channel the guest made: an accepted connection, or a socket another process sent. */
		adopt(id: number, local: Addr, remote: Addr): this {
			d.svc().adopt(id, this);
			this.#id = id;
			this.#local = local;
			this.#remote = remote;
			this.#open = true;
			return this;
		}
		/** Give the socket up, for another thread of the program: what its take() needs. */
		release(): object {
			const svc = d.svc(), id = this.#id;
			if (this.#credit) {
				// The answer to anything asked now comes after all that was read.
				svc.readStop(id, 0);
				svc.call(FSOP.CHANFD, new Args().u32(id).u8(0));
				this.#reading = false;
				for (const m of svc.pending(id)) this.event(m[4]!, m.subarray(5));
			}
			const state = { id, local: this.#local, remote: this.#remote, open: this.#open, incoming: this.#incoming.splice(0).map(({ data, status }) => ({ data: data?.slice(), status })) };
			svc.pass(id);
			this.#closed = true;
			this.#id = 0;
			this.#hold();
			this.#scope.emitDestroy();
			return state;
		}
		take({ id, local, remote, open, incoming }: any): this {
			d.svc().claim(id, this);
			this.#id = id;
			this.#local = local;
			this.#remote = remote;
			this.#open = open;
			this.#incoming = incoming;
			this.#over = incoming.at(-1)?.status !== undefined;
			return this;
		}
		/** As libuv: a handle keeps the program running while it reads or listens, unless unref'd; a request always does. */
		#hold(): void {
			const on = !this.#closed && ((this.#ref && (this.#listening || (this.#reading && !this.#ended))) || !!this.#connecting || !!this.#shutdown || this.#inflight > 0);
			if (on !== this.#held) d.hold(on ? 1 : -1);
			this.#held = on;
		}
		/** A callback of a request's. */
		#completion(provider: string, req: any, args: (status: number) => unknown[]): (status: number) => void {
			const scope = new AsyncResource(provider);
			return (status) => {
				if (typeof req.oncomplete === "function") scope.runInAsyncScope(req.oncomplete, req, ...args(status));
			};
		}

		// -- of every handle -------------------------------------------------------------
		getAsyncId(): number { return this.#scope.asyncId(); }
		getProviderType(): number { return providers[this.#provider] ?? 0; }
		/** http's agent uses the socket for another request: to async_hooks it is a new one. */
		asyncReset(): void {
			this.#scope.emitDestroy();
			this.#scope = new AsyncResource(this.#provider, { requireManualDestroy: true });
		}
		ref(): void {
			this.#ref = true;
			this.#hold();
		}
		unref(): void {
			this.#ref = false;
			this.#hold();
		}
		hasRef(): boolean { return this.#ref && !this.#closed; }
		/** The guest process's file descriptor. */
		get fd(): number {
			if (this.#fd !== undefined) return this.#fd;
			if (!this.#id) return -1;
			const { errno, data } = d.svc().call(FSOP.CHANFD, new Args().u32(this.#id).u8(this.#stdio ?? 0));
			return errno ? -1 : (this.#fd = i32(data));
		}
		close(cb?: () => void): void {
			this.#close(() => {
				if (this.#stdio !== undefined) this.#endStdio();
				else if (this.#id) d.svc().free(this.#id);
			}, cb);
		}
		/** Close a TCP connection with an RST. */
		reset(cb?: () => void): number {
			if (this.#closed) return 0;
			this.#close(() => {
				if (!this.#id) return;
				d.svc().request(this.#id, SVCOP.RESET, new Args());
				d.svc().forget(this.#id);
			}, cb);
			return 0;
		}
		#close(free: () => void, cb: (() => void) | undefined): void {
			if (this.#closed) return;
			this.#closed = true;
			untrack(this);
			free();
			this.#reading = this.#listening = this.#open = false;
			this.#id = this.#inflight = 0;
			for (const { handle } of this.#incoming.splice(0)) (handle as LibuvStreamWrap | undefined)?.close();
			this.#hold();
			// First for the requests this cancels.
			atClosing(() => {
				const calls: Array<() => void> = [];
				const cancel = (done: (status: number) => void) => calls.push(() => done(uv(E.ECANCELED)));
				if (this.#connecting) cancel(this.#connected());
				for (const w of this.#writes.splice(0)) cancel(w.done);
				if (this.#shutdown) cancel(this.#shutdown);
				this.#shutdown = undefined;
				calls.push(() => {
					this.#scope.emitDestroy();
					if (cb) this.#scope.runInAsyncScope(cb, this);
				});
				inTurn(calls);
			});
		}
		#endStdio(): void {
			const svc = d.svc();
			if (this.#stdio === 0) svc.weof(this.#id, 0);
			else if (!this.#over) svc.closeRead(this.#id, this.#stdio!);
			this.#onStdioEnd?.();
		}

		// -- a server ------------------------------------------------------------------
		bindTo(kind: 0 | 1, address: string, port: number, flags: number): number {
			if (this.#closed) return uv(E.EBADF);
			if (this.#id) return uv(E.EINVAL);
			const r = this.#channel().bind(this.#id, kind, address, port, flags);
			if (!r.errno) {
				this.#local = r.local;
				return 0;
			}
			this.#forget();
			if (kind === 0 && r.errno === E.EADDRINUSE) {
				this.#delayed = r.errno;
				this.#wanted = { address, flags };
				return 0;
			}
			return uvSocket(r.errno);
		}
		listen(backlog: number): number {
			if (this.#delayed) return uv(this.#delayed);
			if (!this.#id) {
				const e = this instanceof TCP ? this.bindTo(0, "0.0.0.0", 0, 0) : uv(E.EINVAL);
				if (e) return e;
			}
			const r = d.svc().listenOn(this.#id, backlog);
			if (r.errno) return uv(r.errno);
			this.#local = r.local;
			this.#listening = true;
			this.#hold();
			return 0;
		}

		// -- connecting ------------------------------------------------------------------
		connectTo(provider: string, req: any, kind: 0 | 1, address: string, port: number): number {
			if (this.#closed) return uv(E.EBADF);
			this.#connecting = { req, scope: new AsyncResource(provider) };
			this.#hold();
			if (this.#delayed) {
				const status = uv(this.#delayed);
				this.#delayed = 0;
				setImmediate(() => { if (this.#connecting) this.#connected()(status); });
			} else this.#channel().connect(this.#id, kind, address, port);
			return 0;
		}
		#connected(): (status: number) => void {
			const { req, scope } = this.#connecting!;
			this.#connecting = undefined;
			this.#hold();
			return (status) => {
				if (typeof req.oncomplete === "function") scope.runInAsyncScope(req.oncomplete, req, status, this, req, !status, !status);
			};
		}
		/** Take over a stream socket the guest process has open. */
		open(fd: number): number {
			if (this.#id && fd === this.fd) return 0;
			const r = this.#channel().open(this.#id, fd, this.#ipc);
			if (r.errno) {
				this.#forget();
				return uv(r.errno);
			}
			this.#fd = fd;
			this.#local = r.local;
			this.#remote = r.remote;
			this.#open = true;
			return 0;
		}

		// -- a child's end of a pipe (childbinding.ts) -------------------------------------
		/** One of the three stdio streams of the child on channel `id`; `ended` is told when nothing more comes of it. */
		attach(id: number, stream: number, ended: () => void): void {
			this.#id = id;
			this.#stdio = stream;
			this.#onStdioEnd = ended;
			this.#open = true;
		}
		/** The child was not started: its end is closed. */
		fail(): void {
			this.#open = true;
			this.#broken = E.EPIPE;
			this.#arrived({ status: UV_EOF });
		}
		get stdioEnded(): boolean { return this.#closed || this.#stdio === 0 || this.#over; }
		/** Whether something that came is told only in a later turn. */
		get late(): boolean { return this.#scheduled && this.#reading; }
		/** Make a pair of sockets: the descriptor of the other one for a child, or a negative errno. */
		pair(): number {
			const { fd, errno } = this.#channel().pair(this.#id);
			if (errno) {
				this.#forget();
				return uv(errno);
			}
			this.#open = true;
			return fd;
		}
		/** The descriptor for a child to use as its own, which then gets what is not read yet. */
		share(): number {
			if (this.#credit && this.#id) d.svc().readStop(this.#id, this.#stdio ?? 0);
			this.#credit = 0;
			return this.fd;
		}

		// -- reading ---------------------------------------------------------------------
		readStart(): number {
			if (this.#closed || !this.#open) return uv(this.#closed ? E.EBADF : E.ENOTCONN);
			this.#reading = true;
			this.#hold();
			if (this.#incoming.length) this.#schedule();
			this.#want();
			return 0;
		}
		readStop(): number {
			this.#reading = false;
			this.#hold();
			return 0;
		}
		/** Something came that nobody has asked for yet. */
		hasPendingRead(): boolean { return this.#incoming.length > 0 || (!!this.#id && d.svc().pending(this.#id).length > 0); }
		useUserBuffer(buffer: Uint8Array): void { this.#userBuffer = buffer; }
		#want(): void {
			if (this.#over || !this.#id || this.#stdio === 0 || this.#credit >= GRANT / 2) return;
			if (!this.#asked) {
				// libuv first reads when the program is done with what it does now, which may take long: what came by then is one chunk.
				this.#asked = true;
				return void d.process.nextTick(() => { if (this.#reading) this.#want(); });
			}
			d.svc().read(this.#id, this.#stdio ?? 0, GRANT - this.#credit);
			this.#credit = GRANT;
		}
		#arrived(item: Incoming): void {
			if (item.status !== undefined) this.#over = true;
			// The end of a pipe is told at once: libuv sees that the other side hung up.
			const later = waiting > 0 || (this.#turn === turn() && (!item.status || this instanceof TCP));
			if (this.#reading && !later && !this.#incoming.length && !this.#scheduled) this.#deliver(item);
			else this.#incoming.push(item);
			if (this.#reading && later) this.#schedule();
			if (this.#reading) this.#want();
		}
		/** What came while the program did not read, in turns of the loop's own. */
		#schedule(): void {
			if (this.#scheduled) return;
			this.#scheduled = true;
			waiting++;
			setImmediate(() => {
				this.#scheduled = false;
				waiting--;
				if (!this.#reading) return;
				const item = this.#next();
				if (this.#incoming.length) this.#schedule();
				if (item) this.#deliver(item);
			});
		}
		/** What one read gives: small pieces that came one after the other are one by now. */
		#next(): Incoming | undefined {
			const all = this.#incoming;
			let n = 0, size = 0;
			while (n < all.length && all[n]!.data && !all[n]!.handle && size + all[n]!.data!.length <= CHUNK) size += all[n++]!.data!.length;
			if (n < 2) return all.shift();
			const data = new Uint8Array(size);
			let at = 0;
			for (const { data: part } of all.splice(0, n)) {
				data.set(part!, at);
				at += part!.length;
			}
			return { data };
		}
		#deliver({ data, handle, status = 0 }: Incoming): void {
			if (!data) {
				this.#ended = true;
				this.#hold();
				if (this.#reader) this.#reader.end(status);
				else this.#read(status, 0);
				return;
			}
			if (data.length < CHUNK) this.#turn = turn();
			if (this.#reader) {
				this.bytesRead += data.length;
				return this.#reader.data(data);
			}
			const buffer = this.#userBuffer;
			if (!buffer) {
				if (handle) this.pendingHandle = handle;
				this.bytesRead += data.length;
				this.#read(data.length, data.byteOffset, data.buffer);
				return;
			}
			const n = Math.min(buffer.length, data.length);
			if (n < data.length) {
				this.#incoming.unshift({ data: data.subarray(n) });
				this.#schedule();
			}
			buffer.set(data.subarray(0, n));
			this.bytesRead += n;
			const next = this.#read(n, 0);
			if (next) this.#userBuffer = next;
		}
		#read(status: number, offset: number, buffer?: ArrayBufferLike): Uint8Array | undefined {
			state[kReadBytesOrError] = status;
			state[kArrayBufferOffset] = offset;
			return this.onread && this.#scope.runInAsyncScope(this.onread, this, buffer);
		}

		// -- writing ---------------------------------------------------------------------
		/** What is not written yet, as #send() counts it. */
		get writeQueueSize(): number { return this.#inflight < WINDOW ? 0 : this.#inflight; }
		/** Send bytes, with the socket of the channel `handle` if there is one: a negative errno, 0: done, 1: `done` will be called. */
		#send(data: Uint8Array, done: () => (status: number) => void, handle?: number): number {
			if (this.#closed || !this.#open) return uv(E.EBADF);
			if (this.#broken) return uv(this.#broken);
			if (!data.length) return 0;
			d.svc().write(this.#id, 0, data, handle);
			this.bytesWritten += data.length;
			this.#inflight += data.length;
			this.#hold();
			if (this.#inflight < WINDOW) return 0;
			this.#writes.push({ at: this.bytesWritten, done: done() });
			return 1;
		}
		/** lib/ passes a request, or (from Node 24.23 on) null and gets one if the write is not done at once. */
		#write(req: any, data: Uint8Array, handle?: { id: number }): unknown {
			state[kBytesWritten] = data.length;
			state[kLastWriteWasAsync] = 0;
			if (kLastWriteErr !== undefined) state[kLastWriteErr] = 0;
			// A server that is closed, or a socket already sent, has no channel any more.
			if (handle && !handle.id) return uv(E.EBADF);
			const r = req ?? new WriteWrap();
			const sent = this.#send(data, () => this.#completion("WRITEWRAP", r, (status) => [status, this, undefined]), handle?.id);
			if (sent <= 0) return sent;
			state[kLastWriteWasAsync] = 1;
			if (req) return 0;
			r.writeStatus = null;
			return r;
		}
		writeBuffer(req: unknown, data: Uint8Array): unknown { return this.#write(req, data); }
		writeUtf8String(req: unknown, s: string, handle?: { id: number }): unknown { return this.#write(req, Buf.from(s, "utf8"), handle); }
		writeAsciiString(req: unknown, s: string): unknown { return this.#write(req, Buf.from(s, "latin1")); }
		writeLatin1String(req: unknown, s: string): unknown { return this.#write(req, Buf.from(s, "latin1")); }
		writeUcs2String(req: unknown, s: string): unknown { return this.#write(req, Buf.from(s, "utf16le")); }
		/** `chunks`: buffers, or each chunk followed by its encoding. */
		writev(req: unknown, chunks: any[], allBuffers: boolean): unknown {
			const parts: Uint8Array[] = allBuffers ? chunks : [];
			if (!allBuffers) for (let i = 0; i < chunks.length; i += 2) parts.push(typeof chunks[i] === "string" ? Buf.from(chunks[i], chunks[i + 1]) : chunks[i]);
			return this.#write(req, Buf.concat(parts));
		}
		shutdown(req: any): number {
			if (this.#closed || !this.#open) return uv(E.ENOTCONN);
			this.#finish(this.#completion("SHUTDOWNWRAP", req, (status) => [status, this, undefined]));
			return 0;
		}
		/** Nothing more is written; `done` when all is. */
		#finish(done: (status: number) => void): void {
			d.svc().weof(this.#id, 0);
			this.#shutdown = done;
			this.#hold();
			if (!this.#inflight) setImmediate(() => {
				if (!this.#closed) this.#finished(0)?.();
			});
		}
		#finished(status: number): (() => void) | undefined {
			const done = this.#shutdown;
			this.#shutdown = undefined;
			this.#hold();
			return done && (() => done(status));
		}
		#acked(n: number): void {
			if (this.#broken) return;
			this.#inflight -= n;
			const calls: Array<() => void> = [];
			while (this.#writes.length && this.#writes[0]!.at - (this.bytesWritten - this.#inflight) < WINDOW) {
				const { done } = this.#writes.shift()!;
				calls.push(() => done(0));
			}
			const finished = this.#inflight ? undefined : this.#finished(0);
			if (finished) calls.push(finished);
			this.#hold();
			inTurn(calls);
		}
		/** The other end is gone. Writes that wait fail; for one that counted as done the socket does, as it would have been told then. */
		#failed(errno: number): void {
			this.#broken = E.EPIPE;
			this.#inflight = 0;
			const status = uv(errno);
			const calls = this.#writes.splice(0).map(({ done }) => () => done(status));
			const owner = (this as any)[owner_symbol];
			// (Native code over the handle finds out when it reads, or writes again.)
			if (!calls.length && !this.#reader && owner && !owner.destroyed) {
				const { ErrnoException } = require("internal/errors");
				calls.push(() => this.#scope.runInAsyncScope(() => owner.destroy(new ErrnoException(status, "write"))));
			}
			const finished = this.#finished(status);
			if (finished) calls.push(finished);
			inTurn(calls);
		}

		// -- options ---------------------------------------------------------------------
		// (The guest turns TCP_NODELAY on for every connection.)
		setNoDelay(): number { return 0; }
		setBlocking(): number { return 0; }
		setSimultaneousAccepts(): number { return 0; }
		protected option(what: number, ...args: number[]): number {
			if (!this.#id) return uv(E.EBADF);
			const a = new Args().u32(this.#id).u8(what);
			for (const v of args) a.u32(v);
			const { errno, data } = d.svc().call(FSOP.SOCKOPT, a);
			return errno ? uv(errno) : i32(data);
		}
		protected setOption(what: number, ...args: number[]): number {
			if (!this.#id) return uv(E.EBADF);
			const a = new Args().u8(what);
			for (const v of args) a.u32(v);
			d.svc().request(this.#id, SVCOP.SETOPT, a);
			return 0;
		}
		protected name(which: "local" | "remote", out: Record<string, unknown>): number {
			if (this.#delayed) return uv(this.#delayed);
			return nameTo(which === "local" ? this.#local : this.#remote, out);
		}

		// -- from the guest ----------------------------------------------------------------
		event(kind: number, p: Uint8Array): void {
			if (this.#closed) return;
			switch (kind) {
				case EV.DATA:
					this.#credit = Math.max(0, this.#credit - (p.length - 1));
					this.#arrived({ data: p.subarray(1), handle: this.#handle });
					this.#handle = undefined;
					break;
				case EV.EOF:
					this.#arrived({ status: UV_EOF });
					this.#onStdioEnd?.();
					break;
				case EV.STREAMERR:
					if (p[5]) this.#failed(i32(p, 1));
					else {
						this.#arrived({ status: uv(i32(p, 1)) });
						this.#onStdioEnd?.();
					}
					break;
				case EV.WACK:
					this.#acked(u32(p));
					break;
				case EV.CONNECTED: {
					const [local, at] = readAddr(p, 0);
					this.#local = local;
					this.#remote = readAddr(p, at)[0];
					this.#open = true;
					if (this.#connecting) this.#connected()(0);
					break;
				}
				case EV.CONNERR: {
					const errno = i32(p);
					this.#forget();
					if (this.#connecting) this.#connected()(uvSocket(errno));
					break;
				}
				case EV.ACCEPTED: {
					const [local, at] = readAddr(p, 4);
					this.#scope.runInAsyncScope(() => {
						const client = (this instanceof TCP ? new TCP(TCP.SOCKET) : new Pipe(Pipe.SOCKET)).adopt(u32(p), local, readAddr(p, at)[0]);
						if (this.onconnection) this.onconnection(0, client);
						else client.close();
					});
					break;
				}
				case EV.HANDLE: {
					// (u8 SO_TYPE: 2 is a datagram socket, which dgram's binding has.)
					const [local, at] = readAddr(p, 5);
					if (p[4] === 2) this.#handle = new (internalBinding("udp_wrap").UDP)(u32(p));
					else this.#handle = (local.family ? new TCP(TCP.SOCKET) : new Pipe(Pipe.SOCKET)).adopt(u32(p), local, readAddr(p, at)[0]);
					break;
				}
			}
		}

		// -- native code -------------------------------------------------------------------
		/** For nativeStream(). */
		static native(handle: LibuvStreamWrap, failed: (status: number) => void): any {
			const { JSStream } = d.lib.internalBinding("js_stream") as any;
			const js = new JSStream();
			// Not before the native code that asked has returned, but before anything else comes from the guest: until then
			// TLS holds back what it has to write, and a shutdown() would leave that behind.
			const later = (finish: (status: number) => void) => (status: number) => void d.process.nextTick(finish, status);
			js.isClosing = () => handle.#closed;
			// When the native code has let go of it, or is gone: the program reads again. (Without this Node aborts.)
			js.onread = (buffer?: ArrayBufferLike) => handle.onread && handle.#scope.runInAsyncScope(handle.onread, handle, buffer);
			js.onreadstart = () => handle.readStart();
			js.onreadstop = () => handle.readStop();
			js.onwrite = (req: any, buffers: Uint8Array[]) => {
				const finish = later((status) => js.finishWrite(req, status));
				const sent = handle.#send(buffers.length === 1 ? buffers[0]! : Buf.concat(buffers), () => finish);
				if (!sent) finish(0);
				return Math.min(sent, 0);
			};
			js.onshutdown = (req: any) => {
				if (handle.#closed || !handle.#open) return uv(E.ENOTCONN);
				handle.#finish(later((status) => js.finishShutdown(req, status)));
				return 0;
			};
			handle.#reader = {
				data: asFromLoop((data) => js.readBuffer(data)),
				end(status) {
					if (status === UV_EOF) return asFromLoop(() => js.emitEOF())();
					state[kReadBytesOrError] = status;
					failed(status);
				},
			};
			return js;
		}
	}

	class TCP extends LibuvStreamWrap {
		static SOCKET = 0;
		static SERVER = 1;
		constructor(type: number) {
			super(type === TCP.SERVER ? "TCPSERVERWRAP" : "TCPWRAP", type === TCP.SERVER ? "TCPServerWrap" : "TCPSocketWrap");
		}
		bind(address: string, port: number, flags = 0): number { return this.bindTo(0, address, port, flags); }
		bind6(address: string, port: number, flags = 0): number {
			return lacksIPv6() ? uv(E.EAFNOSUPPORT) : this.bindTo(0, address, port, flags);
		}
		connect(req: unknown, address: string, port: number): number { return this.connectTo("TCPCONNECTWRAP", req, 0, address, port); }
		connect6(req: unknown, address: string, port: number): number { return lacksIPv6() ? uv(E.EAFNOSUPPORT) : this.connect(req, address, port); }
		getsockname(out: Record<string, unknown>): number { return this.name("local", out); }
		getpeername(out: Record<string, unknown>): number { return this.name("remote", out); }
		/** Seconds, as libuv's uv_tcp_keepalive_ex(), whose defaults for the last two these are. */
		setKeepAlive(on: boolean, idle = 0, interval = 1, count = 10): number { return this.setOption(OPT.KEEPALIVE, on ? 1 : 0, idle, interval, count); }
		setTypeOfService(tos: number): number { return Math.min(this.option(OPT.SET_TOS, tos), 0); }
		getTypeOfService(): number { return this.option(OPT.GET_TOS); }
	}

	class Pipe extends LibuvStreamWrap {
		static SOCKET = 0;
		static SERVER = 1;
		static IPC = 2;
		#path = "";
		constructor(type: number) {
			super(type === Pipe.SERVER ? "PIPESERVERWRAP" : "PIPEWRAP", "PipeWrap", type === Pipe.IPC);
		}
		bind(path: string): number {
			const e = this.bindTo(1, path, 0, 0);
			this.#path = path;
			// As libuv does.
			return e === uv(E.ENOENT) ? uv(E.EACCES) : e;
		}
		connect(req: unknown, path: string): number { return this.connectTo("PIPECONNECTWRAP", req, 1, path, 0); }
		/** Let everybody read (1) or write (2) it. */
		fchmod(mode: number): number {
			const fs = d.builtin("fs");
			try {
				fs.chmodSync(this.#path, fs.statSync(this.#path).mode | (mode & 1 ? 0o444 : 0) | (mode & 2 ? 0o222 : 0));
				return 0;
			} catch (e) {
				return (e as NodeJS.ErrnoException).errno ?? uv(E.EINVAL);
			}
		}
		setPendingInstances(): void {}
	}

	return {
		LibuvStreamWrap, TCP, Pipe, uv,
		tcp_wrap: { TCP, TCPConnectWrap: class TCPConnectWrap {}, constants: { SOCKET: 0, SERVER: 1, UV_TCP_IPV6ONLY: 1, UV_TCP_REUSEPORT: 2 } },
		pipe_wrap: { Pipe, PipeConnectWrap: class PipeConnectWrap {}, constants: { SOCKET: 0, SERVER: 1, IPC: 2, UV_READABLE: 1, UV_WRITABLE: 2 } },
		stream_wrap: { ...streams, LibuvStreamWrap },
		/**
		 * A native stream (a JSStream) that reads and writes what a handle of ours does, which gives its input to it from now on.
		 * `failed` is told when reading fails (the status is in streamBaseState too, as for onread): a JSStream cannot say so.
		 */
		nativeStream: LibuvStreamWrap.native,
		/** internal/util's, of the guest process's file descriptors. */
		guessHandleType(fd: number): string {
			const { errno, data } = d.svc().call(FSOP.UDPFD, new Args().u32(0).u32(fd));
			return FD_TYPES[errno ? 5 : data[0]!]!;
		},
	};
}
