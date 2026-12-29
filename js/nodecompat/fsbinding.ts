// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// What Node's lib/fs gets from C++ (internalBinding 'fs', 'fs_dir',
// 'fs_event_wrap' and fs's constants), on the guest's file systems: each call
// becomes requests to the guest process (protocol.ts). Arguments are checked
// by lib/fs before they come here; nodefs.ts compiles it against this.
//
// Each operation is written once, as a generator that yields requests and is
// given the answers. As in Node, the last argument says how it is wanted: none
// for a synchronous call (blocking the worker), an FSReqCallback, or
// kUsePromises.

import { track, untrack } from "./handles.ts";
import { Args, ERRNO, O, OP, WRITE_CHUNK, sizeOf, utf8 } from "./protocol.ts";
import type { Answer, Bridge } from "./guestfs.ts";

/** A watch of a path in the guest (inotify), for fs.watch. */
export interface Watch {
	errno: number;
	close(): void;
	ref(): void;
	unref(): void;
}

export interface FsBindingDeps {
	bridge: Bridge;
	cwd(): string;
	Buffer: typeof Buffer;
	nextTick(fn: () => void): void;
	/** Throws for what is no descriptor, as the C++ binding does. */
	checkFd(fd: unknown): void;
	/** access's and copyFile's mode: 0 when not given, else 0 to 7. */
	checkMode(mode: unknown): number;
	/** `change` is true for a change of contents or attributes, false for a name's appearance or end. */
	watch(path: string, event: (change: boolean, name: Uint8Array) => void): Watch;
	/** A FileHandle that nobody closed is gone, and its descriptor closed. */
	dropped(fd: number): void;
}

type Req = [number, Uint8Array];
type Gen<T> = Generator<Req, T, Answer>;

const ENOENT = 2, EISDIR = 21, ENAMETOOLONG = 36, ENOSYS = 38, EPERM = 1;
const S_IFMT = 0o170000, S_IFDIR = 0o040000, S_IFLNK = 0o120000, S_IFREG = 0o100000, S_IFSOCK = 0o140000, S_IFIFO = 0o010000;
/** linux dirent types to libuv's. */
const UV_DIRENT: Record<number, number> = { 8: 1, 4: 2, 10: 3, 1: 4, 12: 5, 2: 6, 6: 7 };
/** Fields of one stat in the arrays lib reads. */
const STAT_FIELDS = 18;

export const FS_CONSTANTS = {
	UV_FS_SYMLINK_DIR: 1, UV_FS_SYMLINK_JUNCTION: 2,
	O_RDONLY: O.RDONLY, O_WRONLY: O.WRONLY, O_RDWR: O.RDWR,
	UV_DIRENT_UNKNOWN: 0, UV_DIRENT_FILE: 1, UV_DIRENT_DIR: 2, UV_DIRENT_LINK: 3, UV_DIRENT_FIFO: 4, UV_DIRENT_SOCKET: 5, UV_DIRENT_CHAR: 6, UV_DIRENT_BLOCK: 7,
	S_IFMT, S_IFREG, S_IFDIR, S_IFCHR: 0o020000, S_IFBLK: 0o060000, S_IFIFO, S_IFLNK, S_IFSOCK,
	O_CREAT: O.CREAT, O_EXCL: O.EXCL, UV_FS_O_FILEMAP: 0, O_NOCTTY: O.NOCTTY, O_TRUNC: O.TRUNC, O_APPEND: O.APPEND, O_DIRECTORY: O.DIRECTORY,
	O_NOATIME: O.NOATIME, O_NOFOLLOW: O.NOFOLLOW, O_SYNC: O.SYNC, O_DSYNC: O.DSYNC, O_DIRECT: O.DIRECT, O_NONBLOCK: O.NONBLOCK,
	S_IRWXU: 0o700, S_IRUSR: 0o400, S_IWUSR: 0o200, S_IXUSR: 0o100, S_IRWXG: 0o70, S_IRGRP: 0o40, S_IWGRP: 0o20, S_IXGRP: 0o10, S_IRWXO: 7, S_IROTH: 4, S_IWOTH: 2, S_IXOTH: 1,
	F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1, UV_FS_COPYFILE_EXCL: 1, COPYFILE_EXCL: 1, UV_FS_COPYFILE_FICLONE: 2, COPYFILE_FICLONE: 2, UV_FS_COPYFILE_FICLONE_FORCE: 4, COPYFILE_FICLONE_FORCE: 4,
};

/** Of an answer to WRITEFILE: it was the write that failed (EFBIG, ENOSPC, EDQUOT), not opening the file. */
const WRITE_ERRORS = new Set([27, 28, 122]);

/** An error as Node makes one from libuv's (UVException); `errno` is the positive Linux number. */
export function uvError(errno: number, syscall: string, path?: string, dest?: string): NodeJS.ErrnoException & { dest?: string } {
	const [code, message] = ERRNO[errno] ?? [`E${errno}`, `error ${errno}`];
	const e: NodeJS.ErrnoException & { dest?: string } = new Error(`${code}: ${message}, ${syscall}${path !== undefined ? ` '${path}'` : ""}${dest !== undefined ? ` -> '${dest}'` : ""}`);
	e.errno = -errno;
	e.code = code;
	e.syscall = syscall;
	if (path !== undefined) e.path = path;
	if (dest !== undefined) e.dest = dest;
	return e;
}

export function createFsBinding(d: FsBindingDeps) {
	const { bridge, Buffer: Buf } = d;
	const kUsePromises = Symbol("fs_use_promises_symbol");

	class FSReqCallback {
		oncomplete: ((...a: any[]) => void) | undefined;
		context: unknown;
		bigint: boolean;
		constructor(bigint?: boolean) {
			this.bigint = !!bigint;
		}
	}

	function runSync<T>(g: Gen<T>): T {
		let r = g.next();
		while (!r.done) r = g.next(bridge.sync(r.value[0], r.value[1]));
		return r.value;
	}
	async function runAsync<T>(g: Gen<T>): Promise<T> {
		let r = g.next();
		while (!r.done) {
			let a: Answer;
			try {
				a = await bridge.async(r.value[0], r.value[1]);
			} catch (e) {
				r = g.throw(e);
				continue;
			}
			r = g.next(a);
		}
		return r.value;
	}
	/** Run an operation the way `req` asks. */
	function dispatch(g: Gen<any>, req: unknown): any {
		if (req === undefined) return runSync(g);
		if (req === kUsePromises) return runAsync(g);
		const r = req as FSReqCallback;
		// Out of the promise chain, so that what a callback throws is an uncaught exception.
		runAsync(g).then(
			(v) => d.nextTick(() => (v === undefined ? r.oncomplete!(null) : r.oncomplete!(null, v))),
			(e) => d.nextTick(() => r.oncomplete!(e)),
		);
	}

	// -- arguments ------------------------------------------------------
	const text = (p: unknown): string => (typeof p === "string" ? p : Buf.from(p as Uint8Array).toString());
	/**
	 * A path as the guest process gets it: as it is, since that process's
	 * working directory is the program's (also when the directory is gone),
	 * and a Buffer's bytes, which need not be UTF-8.
	 */
	function abs<T>(p: T, syscall: string): T {
		const n = typeof p === "string" ? Buf.byteLength(p) : (p as Uint8Array).length;
		if (!n) throw uvError(ENOENT, syscall, "");
		if (n >= 4096) throw uvError(ENAMETOOLONG, syscall, text(p));
		return p;
	}
	/** An absolute path without "." and "..", for comparing places. */
	function place(p: string): string {
		const out: string[] = [];
		for (const part of (p.startsWith("/") ? p : `${d.cwd()}/${p}`).split("/")) {
			if (part === "..") out.pop();
			else if (part && part !== ".") out.push(part);
		}
		return `/${out.join("/")}`;
	}
	const within = (inner: string, outer: string) => `${inner}/`.startsWith(`${outer.replace(/\/$/, "")}/`);
	const ck = (a: Answer, syscall: string, path?: string, dest?: string): Uint8Array => {
		if (a.errno) throw uvError(a.errno, syscall, path, dest);
		return a.data;
	};
	const SLASH = Buf.from("/");
	const view = (u: Uint8Array) => new DataView(u.buffer, u.byteOffset, sizeOf(u));
	const asBuffer = (u: Uint8Array) => Buf.from(u.buffer, u.byteOffset, sizeOf(u));
	const encoded = (u: Uint8Array, encoding: unknown): any =>
		encoding === "buffer" ? Buf.from(u.slice().buffer) : asBuffer(u).toString((encoding as BufferEncoding) || "utf8");
	/** What is no position (null, an encoding where lib/ passes one) is the file's own. */
	const position = (p: unknown): number => ((typeof p === "bigint" || Number.isSafeInteger(p)) && (p as number) >= 0 ? Number(p) : -1);

	/** One request on a path. */
	function* onPath(op: number, path: unknown, syscall: string, rest?: (a: Args) => Args): Gen<Uint8Array> {
		const p = text(path);
		const a = new Args().str(abs(path as string, syscall));
		return ck(yield [op, (rest ? rest(a) : a).done()], syscall, p);
	}
	/** One request on a descriptor. */
	function* onFd(op: number, fd: number, syscall: string, rest?: (a: Args) => Args): Gen<Uint8Array> {
		const a = new Args().u32(fd);
		return ck(yield [op, (rest ? rest(a) : a).done()], syscall);
	}
	/** One request on two paths; the first as it is when it is a link's target. */
	function* onTwo(op: number, from: unknown, to: unknown, syscall: string, target = false): Gen<void> {
		const a = text(from), b = text(to);
		ck(yield [op, new Args().str(target ? from as string : abs(from as string, syscall)).str(abs(to as string, syscall)).done()], syscall, a, b);
	}

	// -- stat -------------------------------------------------------------
	function statArray(b: Uint8Array, bigint: boolean): Float64Array | BigInt64Array {
		const v = view(b);
		const u32 = (o: number) => BigInt(v.getUint32(o, true));
		const u64 = (o: number) => v.getBigInt64(o, true);
		const [atime, atimeNs, mtime, mtimeNs, ctime, ctimeNs] = [64, 72, 80, 88, 96, 104].map(u64) as bigint[];
		const fields = [
			u64(16), u32(0), u64(32), u32(4), u32(8), u64(40), u32(12), u64(24), u64(48), u64(56),
			atime!, atimeNs!, mtime!, mtimeNs!, ctime!, ctimeNs!, ctime!, ctimeNs!,
		];
		return bigint ? BigInt64Array.from(fields) : Float64Array.from(fields, Number);
	}
	function* statG(op: number, args: Uint8Array, syscall: string, path: string | undefined, bigint: boolean, throwIfNoEntry: boolean): Gen<Float64Array | BigInt64Array | undefined> {
		const a: Answer = yield [op, args];
		if (a.errno === ENOENT && !throwIfNoEntry) return undefined;
		return statArray(ck(a, syscall, path), bigint);
	}
	const stat = (follow: boolean) => function (path: unknown, bigint: boolean, req?: unknown, throwIfNoEntry?: boolean): any {
		const syscall = follow ? "stat" : "lstat";
		return dispatch((function* () {
			const p = text(path);
			return yield* statG(OP.STAT, new Args().str(abs(path as string, syscall)).u8(follow ? 1 : 0).done(), syscall, p, bigint, throwIfNoEntry !== false);
		})(), req);
	};
	/** The mode of what is at an absolute path, or 0. */
	function* modeG(p: string | Uint8Array, follow: boolean): Gen<number> {
		const a: Answer = yield [OP.STAT, new Args().str(p).u8(follow ? 1 : 0).done()];
		return a.errno ? 0 : view(a.data).getUint32(0, true);
	}

	// -- open files -------------------------------------------------------
	function* openG(path: unknown, flags: number, mode: number): Gen<number> {
		const data = yield* onPath(OP.OPEN, path, "open", (a) => a.u32(flags).u32(mode));
		return view(data).getInt32(0, true);
	}
	function* closeG(fd: number): Gen<void> {
		yield* onFd(OP.CLOSE, fd, "close");
	}
	function* readG(fd: number, into: Uint8Array, pos: number): Gen<number> {
		const data = yield* onFd(OP.READ, fd, "read", (a) => a.u32(Math.min(into.length, 4 << 20)).i64(pos));
		into.set(data.subarray(0, into.length));
		return Math.min(data.length, into.length);
	}
	function* writeG(fd: number, data: Uint8Array, pos: number): Gen<number> {
		let done = 0;
		do {
			const chunk = data.subarray(done, done + WRITE_CHUNK);
			const a: Answer = yield [OP.WRITE, new Args().u32(fd).i64(pos < 0 ? -1 : pos + done).bytes(chunk).done()];
			if (a.errno && !done) throw uvError(a.errno, "write");
			if (a.errno) break;
			const n = view(a.data).getUint32(0, true);
			done += n;
			if (n < sizeOf(chunk)) break;
		} while (done < sizeOf(data));
		return done;
	}
	/** All of it: a file that may not grow takes a part of a write first, and refuses the next. */
	function* writeAllG(fd: number, data: Uint8Array): Gen<void> {
		let done = 0;
		do done += yield* writeG(fd, data.subarray(done), -1);
		while (done < sizeOf(data));
	}
	function* readAllG(fd: number): Gen<Uint8Array> {
		const parts: Uint8Array[] = [];
		for (;;) {
			const c = yield* onFd(OP.READ, fd, "read", (a) => a.u32(256 << 10).i64(-1));
			if (!c.length) break;
			parts.push(c);
		}
		return Buf.concat(parts);
	}
	const bytesOf = (b: ArrayBufferView) => new Uint8Array(b.buffer, b.byteOffset, b instanceof DataView ? b.byteLength : sizeOf(b));

	/** Those that are not closed when they are collected, as ~FileHandle() of C++. */
	const collected = new FinalizationRegistry<number>((fd) => {
		runSync(closeG(fd));
		d.dropped(fd);
	});
	class FileHandle {
		fd: number;
		onread: unknown;
		constructor(fd: number) {
			this.fd = fd;
			collected.register(this, fd, this);
		}
		getAsyncId() { return 0; }
		close(): Promise<void> {
			const fd = this.releaseFD();
			return fd < 0 ? Promise.resolve() : runAsync(closeG(fd));
		}
		closeSync(): void {
			const fd = this.releaseFD();
			if (fd >= 0) runSync(closeG(fd));
		}
		releaseFD(): number {
			const fd = this.fd;
			this.fd = -1;
			collected.unregister(this);
			return fd;
		}
		ref() {}
		unref() {}
	}

	// -- directories --------------------------------------------------------
	function* listG(path: unknown, syscall: string): Gen<Array<{ type: number; name: Uint8Array }>> {
		const b = yield* onPath(OP.READDIR, path, syscall);
		const v = view(b);
		const out: Array<{ type: number; name: Uint8Array }> = [];
		for (let o = 0; o < b.length;) {
			const n = v.getUint32(o + 1, true);
			out.push({ type: UV_DIRENT[b[o]!] ?? 0, name: b.subarray(o + 5, o + 5 + n) });
			o += 5 + n;
		}
		return out;
	}
	function* mkdirpG(p: string, given: string, mode: number): Gen<string | undefined> {
		const make = (): Req => [OP.MKDIR, new Args().str(p).u32(mode).done()];
		let a: Answer = yield make();
		if (!a.errno) return given;
		let first: string | undefined;
		if (a.errno === ENOENT) {
			const parent = p.replace(/\/*[^/]+\/*$/, "");
			if (!parent || parent === p) throw uvError(ENOENT, "mkdir", given);
			first = yield* mkdirpG(parent, parent, mode);
			a = yield make();
			if (!a.errno) return first ?? given;
		}
		const m = yield* modeG(p, true);
		if ((m & S_IFMT) === S_IFDIR) return first;
		throw uvError(a.errno, "mkdir", given);
	}
	/** `given`: what an error names, which is what the program asked to remove. */
	function* rmG(p: string | Uint8Array, given: string, recursive: boolean): Gen<void> {
		let a: Answer = yield [OP.UNLINK, new Args().str(p).done()];
		if (!a.errno || a.errno === ENOENT) return;
		if ((a.errno === EISDIR || a.errno === EPERM) && ((yield* modeG(p, false)) & S_IFMT) === S_IFDIR) {
			if (recursive) {
				for (const e of yield* listG(p, "rm")) {
					yield* rmG(Buf.concat([Buf.from(p as string), SLASH, e.name]), given, true);
				}
			}
			a = yield [OP.RMDIR, new Args().str(p).done()];
			if (!a.errno || a.errno === ENOENT) return;
		}
		throw uvError(a.errno, "rm", given);
	}
	function* copyFileG(from: unknown, to: unknown, flags: number): Gen<void> {
		const src = text(from), dst = text(to);
		const fail = (e: any) => uvError(-e.errno, "copyfile", src, dst);
		let input: number | undefined, output: number | undefined;
		try {
			input = yield* openG(src, O.RDONLY, 0);
			const mode = statArray(yield* onFd(OP.FSTAT, input, "fstat"), false)[1] as number;
			output = yield* openG(dst, O.WRONLY | O.CREAT | (flags & 1 ? O.EXCL : 0), mode & 0o7777);
			const at = statArray(yield* onFd(OP.FSTAT, input, "fstat"), false), to2 = statArray(yield* onFd(OP.FSTAT, output, "fstat"), false);
			// A file onto itself stays as it is: truncating first would empty it.
			if (at[0] === to2[0] && at[7] === to2[7]) return;
			if (flags & 4) throw uvError(ENOSYS, "copyfile");
			yield* onFd(OP.FTRUNCATE, output, "ftruncate", (a) => a.i64(0));
			for (;;) {
				const c = yield* onFd(OP.READ, input, "read", (a) => a.u32(WRITE_CHUNK).i64(-1));
				if (!c.length) break;
				yield* writeG(output, c, -1);
			}
			yield* onFd(OP.FCHMOD, output, "fchmod", (a) => a.u32(mode & 0o7777));
		} catch (e) {
			throw fail(e);
		} finally {
			if (input !== undefined) yield* closeG(input);
			if (output !== undefined) yield* closeG(output);
		}
	}

	// -- times -----------------------------------------------------------
	const times = (a: Args, atime: number, mtime: number): Args => {
		for (const t of [atime, mtime]) {
			const s = Math.floor(t);
			a.i64(s).i64(Math.min(999999999, Math.round((t - s) * 1e6) * 1000));
		}
		return a;
	};

	// -- fs.cpSync's parts that are C++ ----------------------------------------
	const cpError = (code: string, message: string) => Object.assign(new Error(message), { code });
	function* cpEntryG(src: string, dest: string, o: { force: boolean; dereference: boolean; errorOnExist: boolean; verbatim: boolean; times: boolean }): Gen<void> {
		const from = abs(src, "cp"), to = abs(dest, "cp");
		const mode = yield* modeG(from, o.dereference);
		if (!mode) throw uvError(ENOENT, "cp", src);
		const old = yield* modeG(to, false);
		if ((mode & S_IFMT) === S_IFDIR) {
			// The mode comes last: it may be one that lets nothing be made in there.
			if (!old) ck(yield [OP.MKDIR, new Args().str(to).u32((mode & 0o777) | 0o700).done()], "mkdir", dest);
			for (const e of yield* listG(src, "cp")) {
				const name = asBuffer(e.name).toString();
				yield* cpEntryG(`${src}/${name}`, `${dest}/${name}`, o);
			}
			if (!old) ck(yield [OP.CHMOD, new Args().str(to).u32(mode & 0o7777).done()], "chmod", dest);
			return;
		}
		// A link is never put in the place of something else: symlink() fails then.
		if (old && (mode & S_IFMT) !== S_IFLNK) {
			if (!o.force) {
				if (o.errorOnExist) throw cpError("ERR_FS_CP_EEXIST", `Target already exists: cp returned EEXIST (${dest} already exists)`);
				return;
			}
			ck(yield [OP.UNLINK, new Args().str(to).done()], "unlink", dest);
		}
		if ((mode & S_IFMT) === S_IFLNK) {
			let target = asBuffer(ck(yield [OP.READLINK, new Args().str(from).done()], "readlink", src)).toString();
			if (!o.verbatim && !target.startsWith("/")) target = place(`${from}/../${target}`);
			if ((old & S_IFMT) === S_IFLNK) {
				const there = asBuffer(ck(yield [OP.READLINK, new Args().str(to).done()], "readlink", dest)).toString();
				const other = place(there.startsWith("/") ? there : `${to}/../${there}`);
				const dir = ((yield* modeG(from, true)) & S_IFMT) === S_IFDIR;
				if (dir && within(other, place(target))) throw cpError("ERR_FS_CP_EINVAL", `cannot copy ${target} to a subdirectory of self ${other}`);
				if (dir && within(place(target), other)) throw cpError("ERR_FS_CP_SYMLINK_TO_SUBDIRECTORY", `cannot overwrite ${other} with ${target}`);
				ck(yield [OP.UNLINK, new Args().str(to).done()], "unlink", dest);
			}
			ck(yield [OP.SYMLINK, new Args().str(target).str(to).done()], "symlink", target, dest);
			return;
		}
		yield* copyFileG(src, dest, 0);
		if (o.times) yield* keepTimesG(src, dest);
	}
	function* keepTimesG(src: string, dest: string): Gen<void> {
		const s = statArray(yield* onPath(OP.STAT, src, "stat", (a) => a.u8(1)), false) as Float64Array;
		yield* onPath(OP.UTIMES, dest, "utime", (a) => times(a, s[10]! + s[11]! / 1e9, s[12]! + s[13]! / 1e9));
	}

	// -- watchFile: by looking, as libuv's poll does ---------------------------
	class StatWatcher {
		onchange: ((status: number, stats: Float64Array | BigInt64Array) => void) | undefined;
		#bigint: boolean;
		#timer: any;
		#last: Float64Array | BigInt64Array | undefined;
		#status = 0;
		#closed = false;
		constructor(bigint: boolean) {
			this.#bigint = bigint;
		}
		start(path: unknown, interval: number): number {
			const p = text(path);
			const args = () => new Args().str(abs(p, "stat")).u8(1).done();
			const zero = () => (this.#bigint ? new BigInt64Array(STAT_FIELDS) : new Float64Array(STAT_FIELDS));
			let first = true;
			const look = async () => {
				const a = await bridge.async(OP.STAT, args());
				if (this.#closed) return;
				const now = a.errno ? zero() : statArray(a.data, this.#bigint);
				const status = a.errno ? -a.errno : 0;
				const before = this.#last ?? zero();
				// Access time is not a change.
				const changed = first ? status < 0 : status !== this.#status || now.some((v, i) => i !== 10 && i !== 11 && v !== before[i]);
				first = false;
				this.#last = now;
				this.#status = status;
				if (changed) {
					const both = this.#bigint ? new BigInt64Array(2 * STAT_FIELDS) : new Float64Array(2 * STAT_FIELDS);
					both.set(now as any, 0);
					both.set(before as any, STAT_FIELDS);
					this.onchange?.(status, both);
				}
				if (!this.#closed) this.#timer.refresh?.();
			};
			this.#timer = setTimeout(() => void look(), interval);
			if (this.#unref) this.#timer.unref?.();
			void look();
			return 0;
		}
		#unref = false;
		getAsyncId() { return 0; }
		close() {
			this.#closed = true;
			clearTimeout(this.#timer);
		}
		ref() {
			this.#unref = false;
			this.#timer?.ref?.();
		}
		unref() {
			this.#unref = true;
			this.#timer?.unref?.();
		}
	}

	// -- fs.watch ---------------------------------------------------------------
	class FSEvent {
		onchange: ((status: number, event: string, filename: any) => void) | undefined;
		#watch: Watch | undefined;
		#unref = false;
		readonly resource = "FSEventWrap";
		get initialized() { return !!this.#watch; }
		hasRef() { return !!this.#watch && !this.#unref; }
		start(path: unknown, persistent: boolean, _recursive: boolean, encoding: unknown): number {
			const w = d.watch(abs(text(path), "watch"), (change, name) => this.onchange?.(0, change ? "change" : "rename", encoded(name, encoding)));
			if (w.errno) return -w.errno;
			this.#watch = w;
			track(this);
			if (!persistent) this.#unref = true;
			if (this.#unref) w.unref();
			return 0;
		}
		getAsyncId() { return 0; }
		close() {
			this.#watch?.close();
			this.#watch = undefined;
			untrack(this);
		}
		ref() {
			this.#unref = false;
			this.#watch?.ref();
		}
		unref() {
			this.#unref = true;
			this.#watch?.unref();
		}
	}

	const binding = {
		kUsePromises,
		FSReqCallback,
		FileHandle,
		StatWatcher,
		kFsStatsFieldsNumber: STAT_FIELDS,
		statValues: new Float64Array(2 * STAT_FIELDS),
		bigintStatValues: new BigInt64Array(2 * STAT_FIELDS),
		statFsValues: new Float64Array(8),
		bigintStatFsValues: new BigInt64Array(8),

		stat: stat(true),
		lstat: stat(false),
		fstat(fd: number, bigint: boolean, req?: unknown): any {
			d.checkFd(fd);
			return dispatch(statG(OP.FSTAT, new Args().u32(fd).done(), "fstat", undefined, bigint, true), req);
		},
		statfs(path: unknown, bigint: boolean, req?: unknown): any {
			return dispatch((function* () {
				const b = view(yield* onPath(OP.STATFS, path, "statfs"));
				const fields = [0, 8, 16, 24, 32, 40, 48, 56].map((o) => b.getBigInt64(o, true));
				return bigint ? BigInt64Array.from(fields) : Float64Array.from(fields, Number);
			})(), req);
		},
		existsSync(path: unknown): boolean {
			try {
				return !!runSync(modeG(abs(path as string, "stat"), true));
			} catch {
				return false;
			}
		},
		internalModuleStat(path: unknown): number {
			const m = runSync(modeG(abs(path as string, "stat"), true));
			return !m ? -ENOENT : (m & S_IFMT) === S_IFDIR ? 1 : 0;
		},
		access(path: unknown, mode: number, req?: unknown): any {
			mode = d.checkMode(mode);
			return dispatch((function* () { yield* onPath(OP.ACCESS, path, "access", (a) => a.u32(mode)); })(), req);
		},

		open(path: unknown, flags: number, mode: number, req?: unknown): any {
			return dispatch(openG(path, flags, mode), req);
		},
		openFileHandle(path: unknown, flags: number, mode: number, req?: unknown): any {
			return dispatch((function* () { return new FileHandle(yield* openG(path, flags, mode)); })(), req);
		},
		close(fd: number, req?: unknown): any {
			d.checkFd(fd);
			return dispatch(closeG(fd), req);
		},
		read(fd: number, buffer: ArrayBufferView, offset: number, length: number, pos: unknown, req?: unknown): any {
			d.checkFd(fd);
			return dispatch(readG(fd, bytesOf(buffer).subarray(offset, offset + length), position(pos)), req);
		},
		readBuffers(fd: number, buffers: ArrayBufferView[], pos: unknown, req?: unknown): any {
			d.checkFd(fd);
			return dispatch((function* () {
				let at = position(pos), total = 0;
				for (const b of buffers) {
					const n: number = yield* readG(fd, bytesOf(b), at);
					total += n;
					if (at >= 0) at += n;
					if (n < b.byteLength) break;
				}
				return total;
			})(), req);
		},
		writeBuffer(fd: number, buffer: ArrayBufferView, offset: number, length: number, pos: unknown, req?: unknown): any {
			d.checkFd(fd);
			return dispatch(writeG(fd, bytesOf(buffer).slice(offset, offset + length), position(pos)), req);
		},
		writeBuffers(fd: number, buffers: ArrayBufferView[], pos: unknown, req?: unknown): any {
			d.checkFd(fd);
			return dispatch(writeG(fd, Buf.concat(buffers.map(bytesOf)), position(pos)), req);
		},
		writeString(fd: number, data: string, pos: unknown, encoding: BufferEncoding, req?: unknown): any {
			d.checkFd(fd);
			return dispatch(writeG(fd, !encoding || encoding === "utf8" ? utf8(data) : Buf.from(data, encoding), position(pos)), req);
		},
		readFileUtf8(path: unknown, flags: number): string {
			return runSync((function* () {
				if (typeof path === "number") return asBuffer(yield* readAllG(path)).toString();
				if (flags === O.RDONLY) {
					const p = text(path);
					const a: Answer = yield [OP.READFILE, new Args().str(abs(path as string, "open")).done()];
					if (a.errno === EISDIR) throw uvError(EISDIR, "read");
					return asBuffer(ck(a, "open", p)).toString();
				}
				const fd: number = yield* openG(path, flags, 0o666);
				try {
					return asBuffer(yield* readAllG(fd)).toString();
				} finally {
					yield* closeG(fd);
				}
			})());
		},
		writeFileUtf8(path: unknown, data: string, flags: number, mode: number): void {
			runSync((function* () {
				const bytes = utf8(data);
				if (typeof path === "number") {
					yield* writeAllG(path, bytes);
				} else if (bytes.length <= WRITE_CHUNK) {
					const p = text(path);
					const a: Answer = yield [OP.WRITEFILE, new Args().str(abs(path as string, "open")).u32(flags).u32(mode).bytes(bytes).done()];
					if (WRITE_ERRORS.has(a.errno)) throw uvError(a.errno, "write");
					ck(a, "open", p);
				} else {
					const fd: number = yield* openG(path, flags, mode);
					try {
						yield* writeAllG(fd, bytes);
					} finally {
						yield* closeG(fd);
					}
				}
			})());
		},
		ftruncate(fd: number, len: number, req?: unknown): any {
			d.checkFd(fd);
			return dispatch((function* () { yield* onFd(OP.FTRUNCATE, fd, "ftruncate", (a) => a.i64(len)); })(), req);
		},
		fsync(fd: number, req?: unknown): any {
			d.checkFd(fd);
			return dispatch((function* () { yield* onFd(OP.FSYNC, fd, "fsync"); })(), req);
		},
		fdatasync(fd: number, req?: unknown): any {
			d.checkFd(fd);
			return dispatch((function* () { yield* onFd(OP.FDATASYNC, fd, "fdatasync"); })(), req);
		},
		fchmod(fd: number, mode: number, req?: unknown): any {
			d.checkFd(fd);
			return dispatch((function* () { yield* onFd(OP.FCHMOD, fd, "fchmod", (a) => a.u32(mode)); })(), req);
		},
		fchown(fd: number, uid: number, gid: number, req?: unknown): any {
			d.checkFd(fd);
			return dispatch((function* () { yield* onFd(OP.FCHOWN, fd, "fchown", (a) => a.u32(uid).u32(gid)); })(), req);
		},
		futimes(fd: number, atime: number, mtime: number, req?: unknown): any {
			d.checkFd(fd);
			return dispatch((function* () { yield* onFd(OP.FUTIMES, fd, "futime", (a) => times(a, atime, mtime)); })(), req);
		},

		chmod(path: unknown, mode: number, req?: unknown): any {
			return dispatch((function* () { yield* onPath(OP.CHMOD, path, "chmod", (a) => a.u32(mode)); })(), req);
		},
		chown(path: unknown, uid: number, gid: number, req?: unknown): any {
			return dispatch((function* () { yield* onPath(OP.CHOWN, path, "chown", (a) => a.u32(uid).u32(gid)); })(), req);
		},
		lchown(path: unknown, uid: number, gid: number, req?: unknown): any {
			return dispatch((function* () { yield* onPath(OP.LCHOWN, path, "lchown", (a) => a.u32(uid).u32(gid)); })(), req);
		},
		utimes(path: unknown, atime: number, mtime: number, req?: unknown): any {
			return dispatch((function* () { yield* onPath(OP.UTIMES, path, "utime", (a) => times(a, atime, mtime)); })(), req);
		},
		lutimes(path: unknown, atime: number, mtime: number, req?: unknown): any {
			return dispatch((function* () { yield* onPath(OP.LUTIMES, path, "lutime", (a) => times(a, atime, mtime)); })(), req);
		},

		mkdir(path: unknown, mode: number, recursive: boolean, req?: unknown): any {
			return dispatch((function* () {
				if (recursive) {
					const p = text(path);
					return yield* mkdirpG(abs(p, "mkdir"), p, mode);
				}
				yield* onPath(OP.MKDIR, path, "mkdir", (a) => a.u32(mode));
				return undefined;
			})(), req);
		},
		mkdtemp(prefix: unknown, encoding: unknown, req?: unknown): any {
			return dispatch((function* () {
				const given = text(prefix);
				const relative = !given.startsWith("/");
				const full = abs(`${given}XXXXXX`, "mkdtemp");
				const made = ck(yield [OP.MKDTEMP, new Args().str(full).done()], "mkdtemp", `${given}XXXXXX`);
				return encoded(relative ? made.subarray(made.length - Buf.byteLength(given) - 6) : made, encoding);
			})(), req);
		},
		readdir(path: unknown, encoding: unknown, withFileTypes: boolean, req?: unknown): any {
			return dispatch((function* () {
				// libuv sorts what it lists.
				const list = (yield* listG(path, "scandir")).sort((a, b) => Buf.compare(a.name, b.name));
				const names = list.map((e) => encoded(e.name, encoding));
				return withFileTypes ? [names, list.map((e) => e.type)] : names;
			})(), req);
		},
		rmdir(path: unknown, req?: unknown): any {
			return dispatch((function* () { yield* onPath(OP.RMDIR, path, "rmdir"); })(), req);
		},
		rmSync(path: unknown, _maxRetries: number, recursive: boolean): void {
			runSync(rmG(abs(path as string, "rm"), text(path), recursive));
		},
		unlink(path: unknown, req?: unknown): any {
			return dispatch((function* () { yield* onPath(OP.UNLINK, path, "unlink"); })(), req);
		},
		rename(from: unknown, to: unknown, req?: unknown): any {
			return dispatch(onTwo(OP.RENAME, from, to, "rename"), req);
		},
		link(from: unknown, to: unknown, req?: unknown): any {
			return dispatch(onTwo(OP.LINK, from, to, "link"), req);
		},
		symlink(target: unknown, path: unknown, _flags: number, req?: unknown): any {
			return dispatch(onTwo(OP.SYMLINK, target, path, "symlink", true), req);
		},
		readlink(path: unknown, encoding: unknown, req?: unknown): any {
			return dispatch((function* () { return encoded(yield* onPath(OP.READLINK, path, "readlink"), encoding); })(), req);
		},
		realpath(path: unknown, encoding: unknown, req?: unknown): any {
			return dispatch((function* () { return encoded(yield* onPath(OP.REALPATH, path, "realpath"), encoding); })(), req);
		},
		copyFile(from: unknown, to: unknown, mode: number, req?: unknown): any {
			mode = d.checkMode(mode);
			return dispatch(copyFileG(from, to, mode), req);
		},

		cpSyncCheckPaths(src: unknown, dest: unknown, dereference: boolean, recursive: boolean): void {
			runSync((function* () {
				const from = abs(text(src), "cp"), to = abs(text(dest), "cp");
				const a: Answer = yield [OP.STAT, new Args().str(from).u8(dereference ? 1 : 0).done()];
				const s = statArray(ck(a, dereference ? "stat" : "lstat", text(src)), true) as BigInt64Array;
				const b: Answer = yield [OP.STAT, new Args().str(to).u8(dereference ? 1 : 0).done()];
				const t = b.errno ? undefined : (statArray(b.data, true) as BigInt64Array);
				const type = Number(s[1]) & S_IFMT;
				if (t && t[0] === s[0] && t[7] === s[7]) throw cpError("ERR_FS_CP_EINVAL", "src and dest cannot be the same");
				// Also by way of a link: one of the directories the destination is in.
				let inside = type === S_IFDIR && within(place(to), place(from));
				for (let up = place(to); type === S_IFDIR && !inside && up !== "/";) {
					up = up.slice(0, up.lastIndexOf("/")) || "/";
					const u: Answer = yield [OP.STAT, new Args().str(up).u8(1).done()];
					if (u.errno) continue;
					const v = statArray(u.data, true);
					inside = v[0] === s[0] && v[7] === s[7];
				}
				if (inside) throw cpError("ERR_FS_CP_EINVAL", `cannot copy ${text(src)} to a subdirectory of self ${text(dest)}`);
				if (t) {
					const old = Number(t[1]) & S_IFMT;
					if (type === S_IFDIR && old !== S_IFDIR) throw cpError("ERR_FS_CP_DIR_TO_NON_DIR", `cannot overwrite non-directory ${text(dest)} with directory ${text(src)}`);
					if (type !== S_IFDIR && old === S_IFDIR) throw cpError("ERR_FS_CP_NON_DIR_TO_DIR", `cannot overwrite directory ${text(dest)} with non-directory ${text(src)}`);
				}
				if (type === S_IFDIR && !recursive) throw cpError("ERR_FS_EISDIR", `Recursive option is required to copy a directory: ${text(src)}`);
				if (type === S_IFSOCK) throw cpError("ERR_FS_CP_SOCKET", `cannot copy a socket file: ${text(src)}`);
				if (type === S_IFIFO) throw cpError("ERR_FS_CP_FIFO_PIPE", `cannot copy a FIFO pipe: ${text(src)}`);
				if (type !== S_IFDIR && type !== S_IFREG && type !== S_IFLNK && type !== 0o020000 && type !== 0o060000) throw cpError("ERR_FS_CP_UNKNOWN", `cannot copy an unknown file type: ${text(src)}`);
				// The destination's directory is made here.
				const parent = to.replace(/\/*[^/]+\/*$/, "");
				if (parent && !t) yield* mkdirpG(parent, parent, 0o777);
			})());
		},
		cpSyncOverrideFile(src: string, dest: string, mode: number, preserveTimestamps: boolean): void {
			runSync((function* () {
				yield* onPath(OP.UNLINK, dest, "unlink");
				yield* copyFileG(src, dest, mode);
				if (preserveTimestamps) yield* keepTimesG(src, dest);
			})());
		},
		cpSyncCopyDir(src: string, dest: string, force: boolean, dereference: boolean, errorOnExist: boolean, verbatim: boolean, preserveTimestamps: boolean): void {
			runSync(cpEntryG(src, dest, { force, dereference, errorOnExist, verbatim, times: preserveTimestamps }));
		},
	};

	// -- fs_dir: opendir ------------------------------------------------------
	class DirHandle {
		#entries: any[];
		#closed = false;
		constructor(entries: any[]) {
			this.#entries = entries;
		}
		read(encoding: unknown, bufferSize: number, req?: unknown): any {
			const done = () => {
				const some = this.#entries.splice(0, bufferSize);
				return some.length ? some.flatMap((e) => [encoded(e.name, encoding), e.type]) : null;
			};
			// null is a result here (the end), not the absence of one.
			if (req === undefined) return done();
			const r = req as FSReqCallback;
			d.nextTick(() => r.oncomplete!(null, done()));
		}
		close(req?: unknown): any {
			if (this.#closed) return;
			this.#closed = true;
			return req === undefined ? undefined : dispatch((function* () {})(), req);
		}
	}
	function* opendirG(path: unknown): Gen<DirHandle> {
		return new DirHandle(yield* listG(path, "opendir"));
	}
	const fsDir = {
		opendir: (path: unknown, _encoding: unknown, req?: unknown): any => dispatch(opendirG(path), req),
		opendirSync: (path: unknown): DirHandle => runSync(opendirG(path)),
		DirHandle,
	};

	return { fs: binding, fsDir, fsEvent: { FSEvent } };
}
