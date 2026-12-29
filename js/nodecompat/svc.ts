// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The process and socket service of the guest's kwcmd (guest/src/kwcmd.c,
// protocol version 3) as the runtime in the worker uses it: channels (a
// child process, a connected socket, a listening socket) with their frames,
// pulled input and acknowledged output, plus the plain request/answer calls
// (spawnSync, kill, lookup) that ride on the file system service.
//
// This file is the only one that knows the wire format; childproc.ts,
// net.ts, dns.ts build Node's modules on it.

import { Args, OP, type RawStat } from "./protocol.ts";
import type { Answer, Bridge } from "./guestfs.ts";

export const SVCOP = { CONNECT: 2, LISTEN: 3, WRITE: 4, WEOF: 5, READ: 6, FREE: 8, CLOSERD: 9, SEND: 10, RECV: 11, WRITEFD: 15, RDSTOP: 16, SETOPT: 20, RESET: 21 } as const;
export const EV = { DATA: 3, EOF: 4, EXIT: 5, WACK: 6, CONNECTED: 7, CONNERR: 8, LISTENING: 9, LISTENERR: 10, ACCEPTED: 11, STREAMERR: 12, WINSIZE: 13, WATCHED: 14, DGRAM: 15, SENT: 16, DGRAMERR: 17, HANDLE: 20 } as const;
export const FSOP = { SPAWNSYNC: 27, KILL: 28, LOOKUP: 29, SPAWN: 30, TTY: 31, WATCH: 39, UDPBIND: 40, UDPFD: 41, UDPCTL: 42, IFADDRS: 43, PAIR: 45, BIND: 46, LISTEN: 47, OPEN: 48, DUPFD: 49, CHANFD: 50, SOCKOPT: 51, LOOKUPSERVICE: 52 } as const;

/** Data bytes per frame (a frame is at most 65535 bytes, the header of a request 6). */
const CHUNK = 60000;
/** Unacknowledged output the writer lets stand before it makes its caller wait. */
const WINDOW = 256 * 1024;
/** Credit the reader keeps granted. */
const GRANT = 128 * 1024;

export interface Addr { family: 4 | 6 | 0; port: number; address: string }

/** Linux errno numbers to Node's names, descriptions as libuv's. */
export const ERRNAMES: Readonly<Record<number, [string, string]>> = {
	1: ["EPERM", "operation not permitted"], 2: ["ENOENT", "no such file or directory"], 3: ["ESRCH", "no such process"], 4: ["EINTR", "interrupted system call"],
	5: ["EIO", "i/o error"], 7: ["E2BIG", "argument list too long"], 9: ["EBADF", "bad file descriptor"], 11: ["EAGAIN", "resource temporarily unavailable"],
	12: ["ENOMEM", "not enough memory"], 13: ["EACCES", "permission denied"], 20: ["ENOTDIR", "not a directory"], 21: ["EISDIR", "illegal operation on a directory"],
	22: ["EINVAL", "invalid argument"], 24: ["EMFILE", "too many open files"], 26: ["ETXTBSY", "text file is busy"], 32: ["EPIPE", "broken pipe"],
	36: ["ENAMETOOLONG", "name too long"], 38: ["ENOSYS", "function not implemented"], 40: ["ELOOP", "too many symbolic links encountered"],
	71: ["EPROTO", "protocol error"], 89: ["EDESTADDRREQ", "destination address required"], 90: ["EMSGSIZE", "message too long"], 91: ["EPROTOTYPE", "protocol wrong type for socket"], 92: ["ENOPROTOOPT", "protocol not available"], 93: ["EPROTONOSUPPORT", "protocol not supported"],
	95: ["ENOTSUP", "operation not supported on socket"], 97: ["EAFNOSUPPORT", "address family not supported"], 98: ["EADDRINUSE", "address already in use"],
	99: ["EADDRNOTAVAIL", "address not available"], 100: ["ENETDOWN", "network is down"], 101: ["ENETUNREACH", "network is unreachable"],
	103: ["ECONNABORTED", "software caused connection abort"], 104: ["ECONNRESET", "connection reset by peer"], 105: ["ENOBUFS", "no buffer space available"],
	107: ["ENOTCONN", "socket is not connected"], 110: ["ETIMEDOUT", "connection timed out"], 111: ["ECONNREFUSED", "connection refused"],
	113: ["EHOSTUNREACH", "host is unreachable"],
	6: ["ENXIO", "no such device or address"], 16: ["EBUSY", "resource busy or locked"], 17: ["EEXIST", "file already exists"], 18: ["EXDEV", "cross-device link not permitted"],
	19: ["ENODEV", "no such device"], 23: ["ENFILE", "file table overflow"], 25: ["ENOTTY", "inappropriate ioctl for device"], 27: ["EFBIG", "file too large"],
	28: ["ENOSPC", "no space left on device"], 29: ["ESPIPE", "invalid seek"], 30: ["EROFS", "read-only file system"], 31: ["EMLINK", "too many links"],
	39: ["ENOTEMPTY", "directory not empty"], 106: ["EISCONN", "socket is already connected"], 125: ["ECANCELED", "operation canceled"],
};

/** internalBinding('uv') with the guest's errnos: the UV_E* codes (negative errnos), errname and the error map. */
export function uvBinding() {
	const map = new Map<number, [string, string]>([[-4095, ["EOF", "end of file"]]]);
	const out: Record<string, unknown> = { UV_EOF: -4095 };
	for (const [n, [name, msg]] of Object.entries(ERRNAMES)) {
		map.set(-n, [name, msg]);
		out[`UV_${name}`] = -n;
	}
	out.errname = (n: number) => map.get(n)?.[0] ?? `Unknown system error ${n}`;
	// Declared, or the browser's lib (a Proxy that makes up missing properties) hands Node's `errmap ??=` a made-up one.
	out.errmap = undefined;
	out.getErrorMap = () => map;
	out.getErrorMessage = (n: number) => map.get(n)?.[1] ?? `Unknown system error ${n}`;
	return out;
}

/** An Error as Node makes it from a negative errno (new ErrnoException). */
export function errnoError(errno: number, syscall: string, extra: { address?: string; port?: number; path?: string; dest?: string } = {}, spawnfile?: string): NodeJS.ErrnoException {
	const [code, desc] = ERRNAMES[errno] ?? [`E${errno}`, `error ${errno}`];
	let msg = `${syscall} ${code}`;
	if (extra.path !== undefined) msg += ` ${extra.path}`;
	else if (extra.address !== undefined) msg += ` ${extra.address}${extra.port !== undefined ? `:${extra.port}` : ""}`;
	void desc;
	const e = new Error(msg) as NodeJS.ErrnoException & Record<string, unknown>;
	e.errno = -errno;
	e.code = code;
	e.syscall = syscall;
	if (spawnfile !== undefined) e.path = spawnfile;
	Object.assign(e, extra);
	return e;
}

/** Linux signal numbers (identical on arm64 and x86-64 for these). */
export const SIGNALS: Readonly<Record<string, number>> = {
	SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGILL: 4, SIGTRAP: 5, SIGABRT: 6, SIGIOT: 6, SIGBUS: 7, SIGFPE: 8, SIGKILL: 9, SIGUSR1: 10, SIGSEGV: 11, SIGUSR2: 12,
	SIGPIPE: 13, SIGALRM: 14, SIGTERM: 15, SIGCHLD: 17, SIGSTKFLT: 16, SIGCONT: 18, SIGSTOP: 19, SIGTSTP: 20, SIGTTIN: 21, SIGTTOU: 22, SIGURG: 23, SIGXCPU: 24,
	SIGXFSZ: 25, SIGVTALRM: 26, SIGPROF: 27, SIGWINCH: 28, SIGIO: 29, SIGPOLL: 29, SIGPWR: 30, SIGSYS: 31,
};
const SIGNAMES = new Map<number, string>();
for (const [n, v] of Object.entries(SIGNALS)) if (!SIGNAMES.has(v)) SIGNAMES.set(v, n);
export const signalName = (n: number): string => SIGNAMES.get(n) ?? `SIG${n}`;

/** A signal given as Node takes it (name or number, default SIGTERM) as a number. */
export function signalNumber(sig: unknown, dflt = 15): number {
	if (sig === undefined || sig === null) return dflt;
	if (typeof sig === "number") {
		if (!Number.isInteger(sig) || sig < 0) throw Object.assign(new RangeError(`The argument 'signal' must be a valid signal. Received ${sig}`), { code: "ERR_UNKNOWN_SIGNAL" });
		return sig;
	}
	const n = SIGNALS[String(sig)];
	if (n === undefined) throw Object.assign(new TypeError(`Unknown signal: ${String(sig)}`), { code: "ERR_UNKNOWN_SIGNAL" });
	return n;
}

export interface SpawnSpec {
	file: string;
	args: string[];
	env: Record<string, string>;
	cwd?: string;
	detached?: boolean;
	uid?: number;
	gid?: number;
	/** 0 ignore, 1 pipe, 2 inherit, for fds 0 to 2. */
	stdio: [number, number, number];
	/** [to, from]: the child's fd `to` is the guest process's open fd `from`, over `stdio`'s. */
	fds?: Array<[number, number]>;
}

export function spawnArgs(a: Args, s: SpawnSpec): void {
	a.str(s.file).u32(s.args.length);
	for (const x of s.args) a.str(String(x)); // an argument may be a number: C++ makes them strings
	const env = Object.entries(s.env);
	a.u32(env.length);
	for (const [k, v] of env) a.str(`${k}=${v}`);
	a.str(s.cwd ?? "").u8((s.detached ? 1 : 0) | (s.fds?.length ? 2 : 0)).u32(s.uid ?? 0xffffffff).u32(s.gid ?? 0xffffffff);
	a.bytes(Uint8Array.from(s.stdio));
	if (s.fds?.length) {
		a.u32(s.fds.length);
		for (const [to, from] of s.fds) a.u32(to).u32(from);
	}
}

export interface SyncResult {
	/** The errno of a failed spawn (0: it ran). */
	spawnErrno: number;
	pid: number;
	/** null when killed by a signal. */
	status: number | null;
	signal: string | null;
	timedOut: boolean;
	overflow: boolean;
	stdout: Uint8Array;
	stderr: Uint8Array;
}

/** What a channel's owner gets. */
export interface ChanHandler {
	/** One SVCEVT of the channel: kind, and the payload after the kind byte. */
	event(kind: number, p: Uint8Array): void;
}

export interface Svc {
	/** A new channel id. */
	alloc(h: ChanHandler): number;
	/** Take over an id the guest picked (accepted connections). */
	adopt(id: number, h: ChanHandler): void;
	forget(id: number): void;
	/** Start a process on channel `id`: its pid, or the errno of the failure. */
	spawn(id: number, s: SpawnSpec): { pid: number; errno: number };
	/** Watch a path on channel `id` (EV.WATCHED): an errno (0: watching). */
	watch(id: number, path: string): number;
	connect(id: number, kind: 0 | 1, host: string, port: number): void;
	/** `flags`: BIND. */
	listen(id: number, kind: 0 | 1, host: string, port: number, backlog: number, flags?: number): void;
	/** With `handle`, a channel, its socket goes along (only on the IPC channels of pair() and open()). */
	write(id: number, stream: number, data: Uint8Array, handle?: number): void;
	weof(id: number, stream: number): void;
	read(id: number, stream: number, n: number): void;
	/** Take back what read() granted and is not used. */
	readStop(id: number, stream: number): void;
	closeRead(id: number, stream: number): void;
	free(id: number): void;
	/** A request on a channel, and a blocking one: for the modules with operations of their own (udpbinding.ts). */
	request(id: number, op: number, a: Args): void;
	call(op: number, a: Args): Answer;
	callAsync(op: number, a: Args): Promise<Answer>;
	spawnSync(s: SpawnSpec, opts: { timeout?: number; killSignal?: number; maxBuffer?: number; input?: Uint8Array; inputFile?: string }): SyncResult;
	/** An IPC channel on `id`: the descriptor of its other end, for a child (then closeFd()). */
	pair(id: number): { fd: number; errno: number };
	/** A descriptor of a socket channel's, for a child too. */
	dupFd(id: number): { fd: number; errno: number };
	closeFd(fd: number): void;
	/** Sockets made at once, on channel `id`: bound to a path or an address, listening (one of bind(), open() or EV.HANDLE), from an open descriptor. */
	bind(id: number, kind: 0 | 1, host: string, port: number, flags: number): SocketAnswer;
	listenOn(id: number, backlog: number): SocketAnswer;
	open(id: number, fd: number, ipc: boolean): SocketAnswer;
	/** kill(2) in the guest: an errno (0: done). */
	kill(pid: number, sig: number): number;
	/** `flags`: getaddrinfo's, as Linux has them. */
	lookup(host: string, family: 0 | 4 | 6, flags?: number): Promise<Array<{ address: string; family: 4 | 6 }> | { errno: number }>;
	/** Called with each SVCEVT payload (runtime.ts routes the host's messages here). */
	onEvent(data: Uint8Array): void;
	/** Give a channel up for another thread to claim(), which gets its events from now on. What has been read of it is the caller's. */
	pass(id: number): void;
	claim(id: number, h: ChanHandler): void;
	/** What channel `id` has read (or that it has ended) that has come and onEvent() has not been called with yet. */
	pending(id: number): Uint8Array[];
}

export interface SocketAnswer { errno: number; local?: Addr; remote?: Addr }

/** Flags of bind() and listen(): libuv's UV_TCP_IPV6ONLY and UV_TCP_REUSEPORT, and a path others may read or write. */
export const BIND = { IPV6ONLY: 1, REUSEPORT: 2, READABLE: 4, WRITABLE: 8 } as const;

export interface SvcDeps {
	post(data: Uint8Array): void;
	bridge: Bridge;
	/** A channel number nothing else of the program has, its worker threads included (workers.ts). */
	nextId?(): number;
	/** Tell the host about a channel that goes from one thread of the program to another (workers-host.ts); undefined where there are none. */
	tell?(message: { t: "wk-pass" | "wk-chan"; id: number } | { t: "wk-late"; data: Uint8Array }): void;
	/** The payloads for onEvent() that have come and wait for the program to be done with what it does. */
	arrived?(): readonly Uint8Array[];
}

export function createSvc(deps: SvcDeps): Svc {
	const handlers = new Map<number, ChanHandler>();
	let next = 1;
	const dec = new TextDecoder();
	const frame = (id: number, op: number, body: Uint8Array): Uint8Array => {
		const f = new Uint8Array(5 + body.length);
		new DataView(f.buffer).setUint32(0, id, true);
		f[4] = op;
		f.set(body, 5);
		return f;
	};
	const request = (id: number, op: number, a: Args) => deps.post(frame(id, op, a.done()));
	const noArgs = () => new Args();
	/** The calls a guest of protocol version 3 may not have yet. */
	const newer = (op: number, a: Args): Answer => {
		const r = deps.bridge.sync(op, a.done());
		if (r.errno === 38) throw Object.assign(new Error("this needs a newer guest: its kwcmd cannot pass sockets between processes (fork, cluster): update the base image"), { code: "ERR_UNSUPPORTED_OPERATION" });
		return r;
	};
	const descriptor = (r: Answer) => ({ errno: r.errno, fd: r.errno ? -1 : i32(r.data) });
	const socket = (r: Answer): SocketAnswer => {
		if (r.errno) return { errno: r.errno };
		const [local, o] = readAddr(r.data, 0);
		return { errno: 0, local, remote: readAddr(r.data, o)[0] };
	};

	return {
		alloc(h) {
			const id = deps.nextId?.() ?? next++;
			handlers.set(id, h);
			return id;
		},
		adopt(id, h) {
			handlers.set(id, h);
		},
		forget(id) {
			handlers.delete(id);
		},
		pass(id) {
			// A connection a server took in the meantime is the other thread's.
			handlers.set(id, { event: (kind, p) => { if (kind === EV.ACCEPTED) deps.tell!({ t: "wk-late", data: frame(id, kind, p) }); } });
			deps.tell!({ t: "wk-pass", id });
		},
		claim(id, h) {
			handlers.set(id, h);
			deps.tell!({ t: "wk-chan", id });
		},
		spawn(id, s) {
			const a = new Args().u32(id);
			spawnArgs(a, s);
			const r = deps.bridge.sync(FSOP.SPAWN, a.done());
			return r.errno ? { pid: 0, errno: r.errno } : { pid: u32(r.data), errno: 0 };
		},
		watch(id, path) {
			return deps.bridge.sync(FSOP.WATCH, new Args().u32(id).str(path).done()).errno;
		},
		connect(id, kind, host, port) {
			request(id, SVCOP.CONNECT, new Args().u8(kind).str(host).u32(port));
		},
		listen(id, kind, host, port, backlog, flags = 0) {
			request(id, SVCOP.LISTEN, new Args().u8(kind).str(host).u32(port).u32(backlog).u32(flags));
		},
		write(id, stream, data, handle) {
			for (let o = 0; o < data.length; o += CHUNK) {
				const part = data.subarray(o, o + CHUNK);
				if (handle !== undefined && !o) request(id, SVCOP.WRITEFD, new Args().u32(handle).u8(stream).bytes(part));
				else request(id, SVCOP.WRITE, new Args().u8(stream).bytes(part));
			}
		},
		weof(id, stream) {
			request(id, SVCOP.WEOF, new Args().u8(stream));
		},
		read(id, stream, n) {
			request(id, SVCOP.READ, new Args().u8(stream).u32(n));
		},
		readStop(id, stream) {
			request(id, SVCOP.RDSTOP, new Args().u8(stream));
		},
		closeRead(id, stream) {
			request(id, SVCOP.CLOSERD, new Args().u8(stream));
		},
		free(id) {
			request(id, SVCOP.FREE, noArgs());
			handlers.delete(id);
		},
		request,
		call: (op, a) => deps.bridge.sync(op, a.done()),
		callAsync: (op, a) => deps.bridge.async(op, a.done()),
		spawnSync(s, opts) {
			const a = new Args();
			spawnArgs(a, s);
			a.u32(opts.timeout ?? 0).u32(opts.killSignal ?? 15).u32(opts.maxBuffer ?? 0).str(opts.inputFile ?? "");
			if (opts.input) a.bytes(opts.input);
			const r = deps.bridge.sync(FSOP.SPAWNSYNC, a.done());
			if (r.errno) return { spawnErrno: r.errno, pid: 0, status: null, signal: null, timedOut: false, overflow: false, stdout: new Uint8Array(), stderr: new Uint8Array() };
			const d = r.data;
			const dv = new DataView(d.buffer, d.byteOffset, d.length);
			const spawnErrno = dv.getInt32(0, true);
			if (spawnErrno) return { spawnErrno, pid: 0, status: null, signal: null, timedOut: false, overflow: false, stdout: new Uint8Array(), stderr: new Uint8Array() };
			const pid = dv.getUint32(4, true);
			const how = d[8]!, val = dv.getInt32(9, true), flags = d[13]!;
			let o = 14;
			const n1 = dv.getUint32(o, true);
			const stdout = d.slice(o + 4, o + 4 + n1);
			o += 4 + n1;
			const n2 = dv.getUint32(o, true);
			const stderr = d.slice(o + 4, o + 4 + n2);
			return { spawnErrno: 0, pid, status: how ? null : val, signal: how ? signalName(val) : null, timedOut: !!(flags & 1), overflow: !!(flags & 2), stdout, stderr };
		},
		pair: (id) => descriptor(newer(FSOP.PAIR, new Args().u32(id))),
		dupFd: (id) => descriptor(newer(FSOP.DUPFD, new Args().u32(id))),
		closeFd(fd) {
			deps.bridge.sync(OP.CLOSE, new Args().u32(fd).done());
		},
		bind: (id, kind, host, port, flags) => socket(newer(FSOP.BIND, new Args().u32(id).u8(kind).str(host).u32(port).u32(flags))),
		listenOn: (id, backlog) => socket(newer(FSOP.LISTEN, new Args().u32(id).u32(backlog))),
		open: (id, fd, ipc) => socket(newer(FSOP.OPEN, new Args().u32(id).u32(fd).u8(ipc ? 1 : 0))),
		kill(pid, sig) {
			return deps.bridge.sync(FSOP.KILL, new Args().u32(pid).u32(sig).done()).errno;
		},
		async lookup(host, family, flags = 0) {
			const r: Answer = await deps.bridge.async(FSOP.LOOKUP, new Args().str(host).u8(family).u32(flags).done());
			if (r.errno) return { errno: r.errno };
			const out: Array<{ address: string; family: 4 | 6 }> = [];
			for (let o = 0; o < r.data.length;) {
				const fam = r.data[o]!, n = r.data[o + 1]!;
				out.push({ family: fam as 4 | 6, address: dec.decode(r.data.subarray(o + 2, o + 2 + n)) });
				o += 2 + n;
			}
			return out;
		},
		pending: (id) => (deps.arrived?.() ?? []).filter((m) => u32(m) === id && (m[4] === EV.DATA || m[4] === EV.EOF || m[4] === EV.STREAMERR)),
		onEvent(data) {
			if (data.length < 5) return;
			const dv = new DataView(data.buffer, data.byteOffset, data.length);
			const id = dv.getUint32(0, true);
			const h = handlers.get(id);
			if (h) h.event(data[4]!, data.subarray(5));
			// A socket for a channel that was closed meanwhile.
			else if (data[4] === EV.ACCEPTED || data[4] === EV.HANDLE) request(u32(data, 5), SVCOP.FREE, noArgs());
		},
	};
}

/** Decodes an address (u8 family, u32 port, u8 length, text) at `o`. */
export function readAddr(p: Uint8Array, o: number): [Addr, number] {
	const dv = new DataView(p.buffer, p.byteOffset, p.length);
	const family = p[o]! as 4 | 6 | 0;
	const port = dv.getUint32(o + 1, true);
	const n = p[o + 5]!;
	return [{ family, port, address: dec.decode(p.subarray(o + 6, o + 6 + n)) }, o + 6 + n];
}
const dec = new TextDecoder();

export const i32 = (p: Uint8Array, o = 0): number => new DataView(p.buffer, p.byteOffset, p.length).getInt32(o, true);
export const u32 = (p: Uint8Array, o = 0): number => new DataView(p.buffer, p.byteOffset, p.length).getUint32(o, true);

/**
 * Reading one stream of a channel as a Readable's source: keeps GRANT
 * bytes of credit out while the consumer keeps up, none while it does not.
 */
export class Pump {
	#svc: Svc;
	#id: number;
	#stream: number;
	#out = 0;
	#push: (d: Uint8Array | null) => boolean;
	ended = false;
	constructor(svc: Svc, id: number, stream: number, push: (d: Uint8Array | null) => boolean) {
		this.#svc = svc;
		this.#id = id;
		this.#stream = stream;
		this.#push = push;
	}
	/** The consumer wants more. */
	want(): void {
		if (this.ended || this.#out >= GRANT / 2) return;
		const n = GRANT - this.#out;
		this.#out += n;
		this.#svc.read(this.#id, this.#stream, n);
	}
	data(d: Uint8Array): void {
		this.#out -= d.length;
		if (this.#push(d)) this.want();
	}
	end(): void {
		if (this.ended) return;
		this.ended = true;
		this.#push(null);
	}
}

/** Writing a stream: how much is in flight, and who waits for it to drop. */
export class Pipe {
	#svc: Svc;
	#id: number;
	#stream: number;
	#inflight = 0;
	#waiter: (() => void) | undefined;
	constructor(svc: Svc, id: number, stream: number) {
		this.#svc = svc;
		this.#id = id;
		this.#stream = stream;
	}
	/** Send `data` (with the socket of channel `handle`: Svc.write); cb runs when the guest has room for more. */
	write(data: Uint8Array, cb: () => void, handle?: number): void {
		this.#svc.write(this.#id, this.#stream, data, handle);
		this.#inflight += data.length;
		if (this.#inflight < WINDOW) cb();
		else this.#waiter = cb;
	}
	acked(n: number): void {
		this.#inflight -= n;
		if (this.#inflight < WINDOW && this.#waiter) {
			const w = this.#waiter;
			this.#waiter = undefined;
			w();
		}
	}
	/** Nothing more to write. */
	eof(): void {
		this.#svc.weof(this.#id, this.#stream);
	}
	/** The stream broke: release anyone waiting. */
	broken(): void {
		this.#inflight = 0;
		const w = this.#waiter;
		this.#waiter = undefined;
		w?.();
	}
	get inflight(): number {
		return this.#inflight;
	}
}

export type { RawStat };
