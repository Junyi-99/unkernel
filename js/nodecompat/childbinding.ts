// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// What Node's lib/child_process gets from C++ (internalBinding 'process_wrap',
// 'pipe_wrap', 'stream_wrap', 'spawn_sync'), on the guest's process service
// (svc.ts): a child is a process of the guest started by kwcmd, its stdio
// three streams over the kwcmd connection. A fork's IPC channel is a UNIX
// socket in the guest: the child connects to the path in NODE_UNKERNEL_IPC
// and both ends speak lines of JSON, which is Node's own "json" serialization.

import { track, untrack } from "./handles.ts";
import type { NetBinding } from "./netbinding.ts";
import { errnoError, i32, Pipe as WritePipe, Pump, signalName, u32, EV, type ChanHandler, type Svc, type SpawnSpec } from "./svc.ts";

export interface ChildBindingDeps {
	svc: Svc;
	hold(d: number): void;
	Buffer: typeof Buffer;
	Duplex: typeof import("node:stream").Duplex;
	nextTick(fn: () => void): void;
	/** Goes with pipes that have `late`. */
	setImmediate?(fn: () => void): void;
	process: any;
	unlink(path: string): void;
	/** Write a guest file (input too big for a request goes through one). */
	writeFile(path: string, data: Uint8Array): void;
	/** Throws where the program was started with --permission and may not start others. */
	allowed?(file: string): void;
	/** net.ts's createServer, for fork's IPC. */
	net(): any;
	/** netbinding.ts's Pipe, where Node's own net runs: then a child can have any number of pipes, sockets as its stdio, and Node's own IPC. */
	Pipe?: NetBinding["Pipe"];
	/** An errno of the guest's as the platform has it (netbinding.ts); without it, as Linux has it. */
	uv?(errno: number): number;
}

/** What a child's process needs of the pipes to it. */
interface ChildPipe {
	attach(id: number, stream: number, ended: () => void): void;
	event(kind: number, p: Uint8Array): void;
	fail(): void;
	readonly stdioEnded: boolean;
	/** Something that came is told only in a later turn of the loop. */
	readonly late?: boolean;
}

const E = { ESRCH: 3, EBADF: 9, EINVAL: 22, EPIPE: 32, ENOBUFS: 105, ETIMEDOUT: 110, ENOTSUP: 95 };
const UV_EOF = -4095;

const kReadBytesOrError = 0, kArrayBufferOffset = 1, kBytesWritten = 2, kLastWriteWasAsync = 3;

/** One entry of the `stdio` array Node's getValidStdio makes. */
interface StdioEntry {
	type: "ignore" | "pipe" | "overlapped" | "inherit" | "fd" | "wrap";
	handle?: any;
	ipc?: boolean;
	fd?: number;
	input?: ArrayBufferView;
}

export function createChildBinding(d: ChildBindingDeps) {
	const { svc, Buffer: Buf, uv = (errno) => -errno } = d;
	const streamBaseState = new Int32Array(5);
	let seq = 0;

	class WriteWrap {}
	class ShutdownWrap {}
	class LibuvStreamWrap {}

	/** A pipe to one of a child's stdio streams (stream 0 is written, 1 and 2 are read), or a fork's IPC channel. */
	class Pipe {
		static SOCKET = 0;
		static SERVER = 1;
		static IPC = 2;
		type: number;
		/** The reader of a stdio pipe: gets a chunk (and answers whether it wants more), null at the end. */
		ondata: ((data: Uint8Array | null) => boolean) | undefined;
		onerror: ((e: Error) => void) | undefined;
		// IPC
		onread: ((ab?: ArrayBuffer) => void) | undefined;
		pendingHandle: unknown = null;
		sockets: unknown;
		writeQueueSize = 0;
		reading = false;
		fd = -1;
		#id = 0;
		#stream = -1;
		#out: WritePipe | undefined;
		#pump: Pump | undefined;
		#closed = false;
		#ended = false;
		#onend: (() => void) | undefined;
		// IPC
		#server: any;
		#sock: any;
		#path = "";
		#queue: Uint8Array[] = [];
		#ipcRef = true;
		#eof = false;

		constructor(type: number) {
			this.type = type;
		}
		get isIpc(): boolean {
			return this.type === Pipe.IPC;
		}
		/** One end of a child's stdio: written (stdin) or read. */
		get stdin(): boolean {
			return this.#stream === 0;
		}
		get stdioEnded(): boolean {
			return this.stdin || this.#ended || this.#closed;
		}

		// -- stdio ----------------------------------------------------------------
		attach(id: number, stream: number, onend: () => void): void {
			this.#id = id;
			this.#stream = stream;
			this.#onend = onend;
			if (stream === 0) this.#out = new WritePipe(svc, id, 0);
			else
				this.#pump = new Pump(svc, id, stream, (data) => {
					if (data) return this.ondata ? this.ondata(data) : false;
					this.#ended = true;
					this.ondata?.(null);
					this.#onend?.();
					return false;
				});
		}
		/** The channel's events for this pipe. */
		event(kind: number, p: Uint8Array): void {
			if (kind === EV.DATA) this.#pump?.data(p.subarray(1));
			else if (kind === EV.EOF) this.#pump?.end();
			else if (kind === EV.WACK) this.#out?.acked(u32(p));
			else if (this.#out) {
				this.#out.broken();
				this.onerror?.(errnoError(i32(p, 1), "write"));
			} else this.#pump?.end();
		}
		/** The spawn failed: nothing will come. */
		fail(): void {
			if (this.stdin) return;
			this.#ended = true;
			this.ondata?.(null);
		}

		/** Start reading for a relay (a program's own readStart is not called: the data goes on to a child). */
		pull(): void {
			this.#pump?.want();
		}
		readStart(): number {
			this.reading = true;
			if (this.isIpc) this.#sock?.resume();
			else this.#pump?.want();
			return 0;
		}
		readStop(): number {
			this.reading = false;
			if (this.isIpc) this.#sock?.pause();
			return 0;
		}
		write(chunk: Uint8Array, cb: () => void): void {
			if (this.#out && !this.#closed) this.#out.write(chunk, cb);
			else cb();
		}
		shutdown(cb: () => void): void {
			if (this.#out && !this.#closed) this.#out.eof();
			cb();
		}
		ref(): void {
			this.#ipcRef = true;
			this.#sock?.ref();
		}
		unref(): void {
			this.#ipcRef = false;
			this.#sock?.unref();
		}
		close(cb?: () => void): void {
			if (this.#closed) return;
			this.#closed = true;
			if (this.#pump && !this.#pump.ended) {
				svc.closeRead(this.#id, this.#stream);
				this.ondata = undefined;
				this.#pump.end();
			}
			if (this.isIpc) {
				this.#sock?.destroy();
				this.#server?.close();
				if (this.#path) d.unlink(this.#path);
			}
			this.#onend?.();
			if (cb) d.nextTick(cb);
		}

		// -- IPC ---------------------------------------------------------------------
		/** Listen for the child's connection: the path for its environment. */
		listen(): string {
			this.#path = `/tmp/.unkernel-ipc-${d.process.pid}-${++seq}`;
			const server = (this.#server = d.net().createServer());
			server.on("connection", (sock: any) => {
				server.close();
				this.#sock = sock;
				if (!this.#ipcRef) sock.unref();
				sock.on("data", (c: Uint8Array) => {
					const ab = new ArrayBuffer(c.length);
					new Uint8Array(ab).set(c);
					streamBaseState[kReadBytesOrError] = c.length;
					streamBaseState[kArrayBufferOffset] = 0;
					this.onread?.(ab);
				});
				sock.on("error", () => {});
				sock.on("close", () => this.#hangup());
				for (const q of this.#queue.splice(0)) sock.write(q);
				if (this.#eof) sock.end();
				if (!this.reading) sock.pause();
			});
			server.on("error", () => this.#hangup());
			server.listen(this.#path);
			server.unref();
			return this.#path;
		}
		#hangup(): void {
			if (this.#closed) return;
			streamBaseState[kReadBytesOrError] = UV_EOF;
			this.onread?.(undefined);
		}
		writeUtf8String(_req: unknown, s: string): number {
			streamBaseState[kLastWriteWasAsync] = 0;
			if (this.#closed) return -E.EPIPE;
			const b = Buf.from(s);
			streamBaseState[kBytesWritten] = b.length;
			if (this.#sock) this.#sock.write(b);
			else this.#queue.push(b);
			return 0;
		}
		writeBuffer(req: unknown, b: Uint8Array): number {
			return this.writeUtf8String(req, Buf.from(b).toString("latin1"));
		}
	}

	/** The pipe_wrap binding. */
	const pipeWrap = { Pipe, PipeConnectWrap: class PipeConnectWrap {}, constants: { SOCKET: 0, SERVER: 1, IPC: 2, UV_READABLE: 1, UV_WRITABLE: 2 } };

	// -- process_wrap ------------------------------------------------------------------
	// The environment variables of the program (not the platform's), when `env` is not given.
	const getEnvPairs = (): string[] => Object.entries(d.process.env as Record<string, unknown>).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${v}`);
	/** As a child gets it; without `pairs` it is this process's. (Without a cwd it is this process's too: kwcmd's own.) */
	const environment = (pairs = getEnvPairs()): Record<string, string> => Object.fromEntries(pairs.map((kv) => {
		const i = kv.indexOf("=");
		return i < 0 ? [kv, ""] : [kv.slice(0, i), kv.slice(i + 1)];
	}));
	const processConstants = { kProcessFlagDetached: 1, kProcessFlagWindowsHide: 2, kProcessFlagWindowsVerbatimArguments: 4 };

	class Process implements ChanHandler {
		onexit: ((code: number, signal: string) => void) | undefined;
		pid: number | undefined;
		readonly resource = "ProcessWrap";
		#id = 0;
		#pipes: Array<ChildPipe | undefined> = [];
		#exited = false;
		#freed = false;
		#held = false;
		#ref = true;

		spawn(file: string, args: string[], cwd: string | undefined, envPairs: string[] | undefined, stdio: StdioEntry[], flags: number, uid?: number, gid?: number): number {
			d.allowed?.(file);
			const env = environment(envPairs);
			if (!d.Pipe) {
				// Node's own variables for its IPC: the guest's node (this runtime) is told the path instead.
				delete env.NODE_CHANNEL_FD;
				delete env.NODE_CHANNEL_SERIALIZATION_MODE;
			}
			const kinds: [number, number, number] = [0, 0, 0];
			const fds: Array<[number, number]> = [];
			const pipes: Array<ChildPipe | undefined> = [];
			/** The child's ends of the pipes made here. */
			const ends: number[] = [];
			const give = (i: number, fd: number) => {
				if (i < 3) kinds[i] = 2;
				fds.push([i, fd]);
			};
			const relays: Array<[Pipe, Pipe, number]> = [];
			let ipc: Pipe | undefined;
			for (let i = 0; i < stdio.length; i++) {
				const s = stdio[i]!;
				if (s.type === "ignore") continue;
				if (d.Pipe && (s.ipc || i > 2) && s.handle && s.type !== "wrap") {
					const fd: number = s.handle.pair();
					if (fd < 0) {
						for (const end of ends) svc.closeFd(end);
						return fd;
					}
					ends.push(fd);
					give(i, fd);
					continue;
				}
				if (s.ipc) {
					ipc = s.handle;
					continue;
				}
				if (s.type === "pipe" || s.type === "overlapped") {
					if (i > 2) return -E.ENOTSUP; // pipes beyond stdio 0 to 2
					kinds[i] = 1;
					pipes[i] = s.handle;
					continue;
				}
				if (s.type === "inherit" || s.type === "fd") {
					const fd = s.fd!;
					// The guest process's own 0 to 2 at their places need no word about it.
					if (fd === i && i < 3) {
						kinds[i] = 2;
						continue;
					}
					give(i, fd);
					continue;
				}
				// 'wrap': another child's pipe, which this child's stdio is joined to.
				const src = s.handle;
				if (d.Pipe) {
					give(i, src.share ? src.share() : src.fd);
					continue;
				}
				if (s.type !== "wrap" || !(src instanceof Pipe) || src.isIpc || i > 2) return -E.EINVAL;
				const relay = new Pipe(Pipe.SOCKET);
				kinds[i] = 1;
				pipes[i] = relay;
				relays.push([relay, src, i]);
			}
			if (ipc) env.NODE_UNKERNEL_IPC = ipc.listen();
			const spec: SpawnSpec = { file, args, env, cwd, detached: !!(flags & processConstants.kProcessFlagDetached), uid, gid, stdio: kinds, fds };
			this.#id = svc.alloc(this);
			const r = svc.spawn(this.#id, spec);
			for (const fd of ends) svc.closeFd(fd);
			if (r.errno) {
				svc.forget(this.#id);
				this.#freed = true;
				// EBADF is the caller's mistake: Node throws.
				if (r.errno === E.EBADF) throw errnoError(r.errno, "spawn");
				// What libuv leaves behind: pipes that end at once.
				const fail = () => pipes.forEach((p) => p?.fail());
				if (d.Pipe) fail();
				else d.nextTick(fail);
				ipc?.close();
				return uv(r.errno);
			}
			this.pid = r.pid;
			this.#pipes = pipes;
			d.hold(1);
			this.#held = true;
			track(this);
			for (let i = 0; i < 3; i++) pipes[i]?.attach(this.#id, i, () => this.#maybeFree());
			// What flows between two children goes through here.
			for (const [relay, src, i] of relays) {
				if (i === 0) {
					// The end is also the end of the first child's own stdout stream.
					const prev = src.ondata;
					src.ondata = (data) => (data ? (relay.write(data, () => {}), true) : (prev?.(null), relay.shutdown(() => {}), false));
					src.pull();
				} else {
					// The other end stays open for whoever else writes to it.
					relay.ondata = (data) => (data ? (src.write(data, () => {}), true) : false);
					relay.pull();
				}
			}
			return 0;
		}

		event(kind: number, p: Uint8Array): void {
			switch (kind) {
				case EV.DATA:
				case EV.EOF:
				case EV.STREAMERR:
					this.#pipes[p[0]!]?.event(kind, p);
					break;
				case EV.WACK:
					this.#pipes[0]?.event(kind, p);
					break;
				case EV.EXIT: {
					const how = p[0]!, val = i32(p, 1);
					this.#exited = true;
					// Node's own pipes keep the program for themselves.
					if (d.Pipe) this.#release();
					// After what the child wrote before.
					const tell = (): void => {
						if (this.#pipes.some((p) => p?.late)) return d.setImmediate!(tell);
						this.onexit?.(how ? 0 : val, how ? signalName(val) : "");
						this.#maybeFree();
					};
					tell();
					break;
				}
			}
		}

		/** Done with the channel once the child is gone and its output has been read. */
		#maybeFree(): void {
			if (this.#freed || !this.#exited) return;
			// (Its stdin is written by whoever owns the pipe, which may be another child.)
			if (!this.#pipes.every((p) => !p || p.stdioEnded)) return;
			this.#freed = true;
			svc.free(this.#id);
			this.#release();
		}
		#release(): void {
			if (this.#held && this.#ref) d.hold(-1);
			this.#held = false;
			untrack(this);
		}
		kill(sig: number): number {
			if (this.pid === undefined || this.#exited) return uv(E.ESRCH);
			return uv(svc.kill(this.pid, sig));
		}
		close(cb?: () => void): void {
			if (cb) d.nextTick(cb);
		}
		ref(): void {
			if (!this.#ref && this.#held) d.hold(1);
			this.#ref = true;
		}
		unref(): void {
			if (this.#ref && this.#held) d.hold(-1);
			this.#ref = false;
		}
		hasRef(): boolean {
			return this.#ref && this.#held;
		}
	}
	const processWrap = { Process, constants: processConstants, getEnvPairs };

	// -- spawn_sync ---------------------------------------------------------------------
	let inputSeq = 0;
	const spawnSync = {
		spawn(o: { file: string; args: string[]; cwd?: string; envPairs?: string[]; stdio?: StdioEntry[]; timeout?: number; maxBuffer?: number; killSignal?: number; detached?: boolean; uid?: number; gid?: number }) {
			d.allowed?.(o.file);
			const env = environment(o.envPairs);
			const stdio = o.stdio ?? [{ type: "pipe" }, { type: "pipe" }, { type: "pipe" }];
			const kinds: [number, number, number] = [0, 0, 0];
			const fds: Array<[number, number]> = [];
			let input: Uint8Array | undefined;
			for (let i = 0; i < stdio.length; i++) {
				const s = stdio[i]!;
				if (s.type === "pipe" || s.type === "overlapped") {
					if (i > 2) return { error: uv(E.ENOTSUP), status: null, signal: null, output: null, pid: 0 };
					kinds[i] = 1;
					if (i === 0 && s.input) input = new Uint8Array(s.input.buffer, s.input.byteOffset, s.input.byteLength);
				} else if (s.type === "inherit" || s.type === "fd") {
					const fd = s.fd!;
					if (fd === i && i < 3) kinds[i] = 2;
					else {
						if (i < 3) kinds[i] = 2;
						fds.push([i, fd]);
					}
				}
			}
			// Input that does not fit a request becomes the child's stdin file.
			let inputFile: string | undefined;
			if (input && input.length > 32 * 1024 && kinds[0] === 1) {
				inputFile = `/tmp/.unkernel-stdin-${d.process.pid}-${++inputSeq}`;
				d.writeFile(inputFile, input);
			}
			let r: ReturnType<Svc["spawnSync"]>;
			try {
				r = svc.spawnSync(
					{ file: o.file, args: o.args, env, cwd: o.cwd, detached: !!o.detached, uid: o.uid, gid: o.gid, stdio: kinds, fds },
					{ timeout: o.timeout && o.timeout > 0 ? o.timeout : 0, killSignal: o.killSignal ?? 15, maxBuffer: !o.maxBuffer || o.maxBuffer === Infinity ? 0 : o.maxBuffer, input: inputFile ? undefined : input, inputFile },
				);
			} finally {
				if (inputFile) d.unlink(inputFile);
			}
			if (r.spawnErrno) return { error: uv(r.spawnErrno), status: null, signal: null, output: null, pid: 0 };
			const out = (b: Uint8Array, piped: boolean) => (piped ? Buf.from(b) : null);
			const res: any = { pid: r.pid, status: r.status, signal: r.signal, output: [null, out(r.stdout, kinds[1] === 1), out(r.stderr, kinds[2] === 1)] };
			if (r.timedOut) res.error = uv(E.ETIMEDOUT);
			else if (r.overflow) res.error = uv(E.ENOBUFS);
			return res;
		},
	};

	// -- what a pipe is wrapped in -----------------------------------------------------------
	// Stands in for net.Socket({ handle }) in internal/child_process: a stream over a Pipe.
	class Socket extends d.Duplex {
		_handle: Pipe | null;
		constructor(o: { handle: Pipe | null; readable?: boolean }) {
			super({ allowHalfOpen: false, autoDestroy: true, emitClose: true, readable: o.readable !== false } as any);
			const h = (this._handle = o.handle ?? null);
			if (h) {
				h.ondata = (data) => (data ? this.push(Buf.from(data.buffer, data.byteOffset, data.length)) : (this.push(null), false));
				h.onerror = (e) => this.destroy(e);
			}
		}
		override _read(): void {
			this._handle?.readStart();
		}
		override _write(chunk: Uint8Array, _enc: string, cb: (e?: Error | null) => void): void {
			if (!this._handle) return cb(Object.assign(new Error("write EPIPE"), { code: "EPIPE", errno: -E.EPIPE, syscall: "write" }));
			this._handle.write(chunk, () => cb());
		}
		override _final(cb: (e?: Error | null) => void): void {
			if (this._handle) this._handle.shutdown(() => cb());
			else cb();
		}
		override _destroy(err: Error | null, cb: (e?: Error | null) => void): void {
			const h = this._handle;
			this._handle = null;
			if (h) h.close(() => cb(err));
			else cb(err);
		}
		ref(): this {
			this._handle?.ref();
			return this;
		}
		unref(): this {
			this._handle?.unref();
			return this;
		}
		setTimeout(): this {
			return this;
		}
	}
	const SocketFn = function (o: { handle: Pipe | null; readable?: boolean }) {
		return new Socket(o);
	} as unknown as typeof Socket;
	SocketFn.prototype = Socket.prototype;

	return {
		binding(name: string): unknown {
			switch (name) {
				case "process_wrap": return processWrap;
				case "pipe_wrap": return pipeWrap;
				case "spawn_sync": return spawnSync;
				case "stream_wrap": return { WriteWrap, ShutdownWrap, LibuvStreamWrap, streamBaseState, kReadBytesOrError, kArrayBufferOffset, kBytesWritten, kLastWriteWasAsync };
				// Only for instanceof: the guest's handles are the pipes.
				case "tcp_wrap": return { TCP: class TCP {}, TCPConnectWrap: class TCPConnectWrap {}, constants: { SOCKET: 0, SERVER: 1, UV_TCP_IPV6ONLY: 1 } };
				case "tty_wrap": return { TTY: class TTY {}, isTTY: () => false };
				case "udp_wrap": return { UDP: class UDP {}, SendWrap: class SendWrap {}, constants: {} };
			}
			return undefined;
		},
		/** `net`, for internal/child_process: it makes sockets over pipes and tells handles by class. */
		net: { Socket: SocketFn, Server: class Server {}, BoundSocket: class BoundSocket {} },
	};
}
