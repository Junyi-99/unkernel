// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// process.stdin, stdout and stderr, and node:tty, as Node's own lib/ makes them
// (internal/bootstrap/switches/is_main_thread, tty): a net.Socket for a pipe, a
// tty.ReadStream or WriteStream for a terminal, plain file streams for a file.
// Here is the handle under them, with what libuv's have, on file descriptors of
// the guest's process (kwcmd.c).
//
// Node writes to all of these synchronously. Here most writes are only sent, in
// order with everything else the program asks of the guest, and count as done;
// a failure (EPIPE) then comes later than Node's. The program does not end
// before it is known.

import { Args, sizeOf, utf8 } from "./protocol.ts";
import { track, untrack, type Handle } from "./handles.ts";
import { PROCOP, run, type ProcessBindings, type ProcessDeps } from "./processbinding.ts";

const E = { EBADF: 9, EINVAL: 22, ENOTSUP: 95 };
const UV_EOF = -4095;
/** The most one OUT carries, with its descriptor. */
const CHUNK = 60000;
/** What a program writes in one turn without waiting. */
const MOST_WRITES = 4096, MOST_BYTES = 256 * 1024;
/** What kwcmd's FDTYPE (op 41) answers for a terminal. */
const TTY_TYPE = 1;
/** kwcmd's modes of a terminal (op 31). */
const MODE = { normal: 0, raw: 1 } as const;

/** What a descriptor is, by libuv's names. */
type Type = "TTY" | "FILE" | "PIPE" | "TCP" | "UNKNOWN";

export interface StdioDeps extends ProcessDeps {
	/** What the process was started with as 0 to 2. */
	types: readonly Type[];
	/** Ask for what stdin has next, once: input() gets it. */
	readStdin(): void;
	nextTick(fn: () => void): void;
	/** Send an OUT without an answer; failed() is told of an error. */
	output(fd: number, args: Uint8Array): void;
}

export type Stdio = ReturnType<typeof createStdio>;

export function createStdio(d: StdioDeps, b: ProcessBindings) {
	const { lib, process, bridge } = d;
	const { uv } = b;
	const { AsyncResource } = lib.require("async_hooks") as typeof import("node:async_hooks");
	const { Buffer: Buf } = lib.require("buffer") as typeof import("node:buffer");
	const { owner_symbol } = (lib.require("internal/async_hooks") as any).symbols as { owner_symbol: symbol };
	const { streamBaseState: state, kReadBytesOrError, kArrayBufferOffset, kBytesWritten, kLastWriteWasAsync, kLastWriteErr } = lib.internalBinding("stream_wrap") as any;
	const size = { rows: d.init.rows, cols: d.init.cols };

	/** Per descriptor: what was written and is not known to be done. */
	interface Output {
		writes: number;
		bytes: number;
		/** Whoever wrote all of that listens for errors at the time of the write, and may not later. */
		heard: boolean;
		stream: any;
	}
	const outputs = new Map<number, Output>();
	/** The same of earlier turns, oldest first. */
	const sent = new Map<number, Output[]>();
	/**
	 * Write all of it to a descriptor, `stream`'s: a negative errno, or 0. It is sent without waiting for an
	 * answer, and one question at the end of the turn tells when all is done; a program that writes much in
	 * one turn waits now and then, or nothing would hold it back.
	 */
	function write(fd: number, data: Uint8Array, stream?: any): number {
		let o = outputs.get(fd);
		if (!o) {
			outputs.set(fd, (o = { writes: 0, bytes: 0, heard: true, stream }));
			d.nextTick(() => {
				const done = outputs.get(fd)!;
				outputs.delete(fd);
				sent.get(fd)?.push(done) ?? sent.set(fd, [done]);
				const answered = () => void sent.get(fd)!.shift();
				bridge.ask(PROCOP.OUT, new Args().u32(fd).done(), answered, answered);
			});
		}
		// The console does not want to hear of errors: it has a listener for them during its write.
		o.heard &&= !stream || stream.listenerCount("error") > 0;
		o.stream ??= stream;
		const size = sizeOf(data);
		o.bytes += size;
		const wait = ++o.writes > MOST_WRITES || o.bytes > MOST_BYTES;
		if (wait) o.writes = o.bytes = 0;
		for (let at = 0; at < size; at += CHUNK) {
			const part = size > CHUNK ? data.subarray(at, at + CHUNK) : data;
			// As Args writes it, for every line a program prints.
			const args = new Uint8Array(4 + Math.min(CHUNK, size - at));
			args[0] = fd;
			args[1] = fd >> 8;
			args[2] = fd >> 16;
			args.set(part, 4);
			if (!wait) d.output(fd, args);
			else {
				const { errno } = bridge.sync(PROCOP.OUT, args);
				if (errno) return uv(errno);
			}
		}
		return 0;
	}
	/** A write failed after it counted as done: the stream ends with that error, as if it had been told at once. */
	function failed(fd: number, errno: number): void {
		const o = sent.get(fd)?.[0] ?? outputs.get(fd);
		const stream = o?.stream;
		if (!stream || stream.destroyed || stream.errored) return;
		if (o.heard && !stream.listenerCount("error")) stream.once("error", () => {});
		const { ErrnoException } = lib.require("internal/errors") as any;
		stream.destroy(new ErrnoException(uv(errno), "write"));
	}

	/** The one that reads stdin. */
	let reader: StdioHandle | undefined;
	/** The guest was asked for input that has not come. */
	let asked = false;
	/** It is to wait with it: whoever else has the same stdin gets it. */
	let withdrawn = false;
	const ask = (): void => {
		if (!asked) {
			asked = true;
			d.readStdin();
		} else if (withdrawn) void bridge.async(PROCOP.STDIN, new Args().u32(1).done());
		withdrawn = false;
	};
	const withdraw = (): void => {
		if (asked && !withdrawn) void bridge.async(PROCOP.STDIN, new Args().u32(0).done());
		withdrawn = asked;
	};

	class StdioHandle implements Handle {
		declare isStreamBase: true;
		declare onread: ((this: unknown, buffer?: ArrayBufferLike) => unknown) | undefined;
		static {
			Object.assign(this.prototype, { isStreamBase: true });
		}
		reading = false;
		bytesRead = 0;
		bytesWritten = 0;
		readonly fd: number;
		readonly resource: string;
		#scope: InstanceType<typeof AsyncResource>;
		#ref = true;
		#held = false;
		#closed = false;
		#reads = false;
		/** What came while nobody read; null: the end. */
		#waiting: Array<Uint8Array | null> = [];

		constructor(fd: number, resource: string) {
			this.fd = fd;
			this.resource = resource;
			this.#scope = new AsyncResource(resource.toUpperCase(), { requireManualDestroy: true });
		}
		getAsyncId(): number { return this.#scope.asyncId(); }
		#hold(): void {
			const on = this.#reads && this.#ref;
			if (on !== this.#held) d.hold(on ? 1 : -1);
			this.#held = on;
			if (this.#reads) track(this);
			else untrack(this);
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
		close(cb?: () => void): void {
			if (this.#closed) return;
			this.readStop();
			this.#closed = true;
			(lib.require("timers") as typeof import("node:timers")).setImmediate(() => {
				this.#scope.emitDestroy();
				if (cb) this.#scope.runInAsyncScope(cb, this);
			});
		}

		readStart(): number {
			if (this.#closed) return uv(E.EBADF);
			// Another descriptor of a terminal: kwcmd reads its stdin only.
			if (this.fd !== 0) return uv(E.ENOTSUP);
			reader = this;
			this.#reads = true;
			this.#hold();
			if (this.#waiting.length) d.nextTick(() => this.#deliver());
			else ask();
			return 0;
		}
		readStop(): number {
			if (this.#reads && !this.#waiting.length) withdraw();
			this.#reads = false;
			this.#hold();
			return 0;
		}
		/** What the guest's stdin had; null: it ended. */
		input(data: Uint8Array | null): void {
			this.#waiting.push(data);
			if (this.#reads) this.#deliver();
		}
		#deliver(): void {
			if (!this.#reads || !this.#waiting.length) return;
			const data = this.#waiting.shift()!;
			state[kReadBytesOrError] = data ? data.length : UV_EOF;
			state[kArrayBufferOffset] = data ? data.byteOffset : 0;
			if (data) this.bytesRead += data.length;
			else {
				// libuv stops reading there.
				this.#reads = false;
				this.#hold();
			}
			if (this.onread) this.#scope.runInAsyncScope(this.onread, this, data?.buffer);
			if (this.#reads) this.#waiting.length ? this.#deliver() : ask();
		}

		#write(data: Uint8Array): number {
			state[kLastWriteWasAsync] = 0;
			if (kLastWriteErr !== undefined) state[kLastWriteErr] = 0;
			if (this.#closed) return uv(E.EBADF);
			state[kBytesWritten] = data.length;
			this.bytesWritten += data.length;
			return write(this.fd, data, (this as any)[owner_symbol]);
		}
		writeBuffer(_req: unknown, data: Uint8Array): number { return this.#write(data); }
		writeUtf8String(_req: unknown, s: string): number { return this.#write(utf8(s)); }
		writeAsciiString(_req: unknown, s: string): number { return this.#write(Buf.from(s, "latin1")); }
		writeLatin1String(_req: unknown, s: string): number { return this.#write(Buf.from(s, "latin1")); }
		writeUcs2String(_req: unknown, s: string): number { return this.#write(Buf.from(s, "utf16le")); }
		/** `chunks`: buffers, or each chunk followed by its encoding. */
		writev(_req: unknown, chunks: any[], allBuffers: boolean): number {
			const parts: Uint8Array[] = allBuffers ? chunks : [];
			if (!allBuffers) for (let i = 0; i < chunks.length; i += 2) parts.push(typeof chunks[i] === "string" ? Buf.from(chunks[i], chunks[i + 1]) : chunks[i]);
			return this.#write(Buf.concat(parts));
		}
		/** Its descriptor stays open, as libuv leaves 0 to 2. */
		shutdown(req: { oncomplete?(status: number): void }): number {
			d.nextTick(() => req.oncomplete?.(0));
			return 0;
		}
		get writeQueueSize(): number { return 0; }
		setBlocking(): number { return 0; }
		useUserBuffer(): void {}
	}

	const isTTY = (fd: number): boolean => {
		if (fd < 3) return d.types[fd] === "TTY";
		const { errno, data } = b.call(PROCOP.FDTYPE, new Args().u32(0).u32(fd));
		return !errno && data[0] === TTY_TYPE;
	};
	class TTY extends StdioHandle {
		constructor(fd: number, ctx: Record<string, unknown>) {
			super(fd, "TTYWrap");
			if (!isTTY(fd)) Object.assign(ctx, { errno: uv(E.EINVAL), code: "EINVAL", message: "invalid argument", syscall: "uv_tty_init" });
		}
		getWindowSize(to: [cols: number, rows: number]): number {
			to[0] = size.cols;
			to[1] = size.rows;
			return 0;
		}
		setRawMode(mode: number): number {
			return uv(b.call(PROCOP.TTY, new Args().u32(mode ? MODE.raw : MODE.normal)).errno);
		}
	}
	const tty_wrap = { TTY, isTTY, UV_TTY_MODE_NORMAL: 0, UV_TTY_MODE_RAW: 1, UV_TTY_MODE_IO: 2, UV_TTY_MODE_RAW_VT: 3 };

	/** node:net for these streams: the platform's, whose sockets are what their handle is. */
	const net = lib.require("net") as any;
	let ttyModule: any;
	const tty = (): any => {
		if (!ttyModule) run(lib, "tty", process, (id) => (id === "net" ? net : d.internal(id)), (name) => (name === "tty_wrap" ? tty_wrap : lib.internalBinding(name)), (ttyModule = {}));
		return ttyModule;
	};

	/** Run Node's file that defines the three on the program's process, and has it listen for signals. */
	function mainThread(): void {
		const files: Record<string, () => unknown> = {
			"internal/util": () => ({ guessHandleType: (fd: number) => d.types[fd] }),
			net: () => ({
				Socket: function (options: { fd: number }) {
					return new net.Socket({ ...options, fd: undefined, handle: new StdioHandle(options.fd, d.types[options.fd] === "TCP" ? "TCPSocketWrap" : "PipeWrap") });
				},
			}),
			tty,
			// Its writes are in order with the others' as they are.
			"internal/fs/sync_write_stream"() {
				const fs = {
					closeSync() {},
					writeSync(fd: number, data: Uint8Array) {
						const errno = write(fd, data, process[fd === 1 ? "stdout" : "stderr"]);
						if (errno) throw new (lib.require("internal/errors") as any).ErrnoException(errno, "write");
					},
				};
				const m = { exports: {} as unknown };
				const params = ["exports", "require", "module", "process", "internalBinding", "primordials"];
				lib.compile(lib.source("internal/fs/sync_write_stream"), params, "node:internal/fs/sync_write_stream")(m.exports, (id: string) => (id === "fs" ? fs : lib.require(id)), m, process, lib.internalBinding, lib.primordials);
				return m.exports;
			},
			fs: () => d.fs(),
			stream: () => lib.require("stream"),
			"internal/process/signal": () => d.internal("internal/process/signal"),
			"internal/v8/startup_snapshot": () => lib.require("internal/v8/startup_snapshot"),
		};
		// The rest of what it loads is for the snapshot Node makes of itself.
		run(lib, "internal/bootstrap/switches/is_main_thread", process, (id) => (Object.hasOwn(files, id) ? files[id]!() : {}), (name) => (name === "process_methods" ? b.process_methods : {}));
	}

	return {
		tty, tty_wrap, write, failed, mainThread,
		/** The answer to readStdin(). */
		input(data: Uint8Array | null): void {
			asked = withdrawn = false;
			reader?.input(data);
		},
		/** A terminal's new size, before the signal. */
		resized(rows: number, cols: number): void {
			Object.assign(size, { rows, cols });
		},
	};
}
