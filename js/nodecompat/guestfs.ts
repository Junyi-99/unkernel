// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Node's `fs` on the guest's file systems: each call becomes requests to the
// guest process (protocol.ts), so a program sees exactly what the guest's
// own programs see: ext4, overlayfs, /proc, other mounts.
//
// Each operation is written once, as a generator that yields requests and
// is given the answers; runSync() answers them by blocking the worker
// (Atomics.wait, bridge.sync) and runAsync() by promises, so fs.xSync(),
// fs.x(cb) and fs.promises.x() share their logic.

import { Args, decodeDir, decodeStat, ERRNO, MAX_REQUEST, O, OP, WRITE_CHUNK, type RawStat } from "./protocol.ts";

export interface Answer { errno: number; data: Uint8Array }

export interface Bridge {
	sync(op: number, args: Uint8Array): Answer;
	async(op: number, args: Uint8Array): Promise<Answer>;
	/** The same without a promise. */
	ask(op: number, args: Uint8Array, done: (a: Answer) => void, failed: (e: Error) => void): void;
}

export interface FsDeps {
	bridge: Bridge;
	cwd: () => string;
	path: typeof import("node:path").posix;
	Buffer: typeof Buffer;
	Readable: typeof import("node:stream").Readable;
	Writable: typeof import("node:stream").Writable;
}

type Req = [number, Uint8Array];
type Gen<T> = Generator<Req, T, Answer>;

export function createFs(deps: FsDeps) {
	const { bridge, path: P, Buffer } = deps;

	// -- errors ---------------------------------------------------------
	function fsError(errno: number, syscall: string, path?: string, dest?: string): NodeJS.ErrnoException {
		const [code, msg] = ERRNO[errno] ?? [`E${errno}`, `error ${errno}`];
		const e: NodeJS.ErrnoException & { dest?: string } = new Error(`${code}: ${msg}, ${syscall}${path !== undefined ? ` '${path}'` : ""}${dest !== undefined ? ` -> '${dest}'` : ""}`);
		e.errno = -errno;
		e.code = code;
		e.syscall = syscall;
		if (path !== undefined) e.path = path;
		if (dest !== undefined) e.dest = dest;
		return e;
	}
	const ck = (a: Answer, syscall: string, path?: string, dest?: string): Uint8Array => {
		if (a.errno) throw fsError(a.errno, syscall, path, dest);
		return a.data;
	};
	const argError = (code: string, msg: string, Ctor: ErrorConstructor = TypeError) => Object.assign(new Ctor(msg), { code });

	// -- drivers --------------------------------------------------------
	function runSync<T>(g: Gen<T>): T {
		let r = g.next();
		while (!r.done) {
			let a: Answer;
			try {
				a = bridge.sync(r.value[0], r.value[1]);
			} catch (e) {
				r = g.throw(e);
				continue;
			}
			r = g.next(a);
		}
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

	// -- arguments ------------------------------------------------------
	/** A path argument as an absolute string. */
	function toPath(p: unknown, name = "path"): string {
		let s: string;
		if (typeof p === "string") s = p;
		else if (p instanceof Uint8Array) s = Buffer.from(p).toString();
		else if (p instanceof URL) {
			if (p.protocol !== "file:") throw argError("ERR_INVALID_URL_SCHEME", "The URL must be of scheme file");
			s = decodeURIComponent(p.pathname);
		} else throw argError("ERR_INVALID_ARG_TYPE", `The "${name}" argument must be of type string or an instance of Buffer or URL. Received ${p === null ? "null" : typeof p}`);
		if (s.includes("\0")) throw argError("ERR_INVALID_ARG_VALUE", `The argument '${name}' must be a string, Uint8Array, or URL without null bytes. Received '${s.replace(/\0/g, "\\x00")}'`);
		return P.resolve(deps.cwd(), s);
	}

	function flagsOf(f: unknown, def: string): number {
		if (f === undefined || f === null) f = def;
		if (typeof f === "number") return f;
		switch (f) {
			case "r": return O.RDONLY;
			case "rs": case "sr": return O.RDONLY | O.SYNC;
			case "r+": return O.RDWR;
			case "rs+": case "sr+": return O.RDWR | O.SYNC;
			case "w": return O.WRONLY | O.CREAT | O.TRUNC;
			case "wx": case "xw": return O.WRONLY | O.CREAT | O.TRUNC | O.EXCL;
			case "w+": return O.RDWR | O.CREAT | O.TRUNC;
			case "wx+": case "xw+": return O.RDWR | O.CREAT | O.TRUNC | O.EXCL;
			case "a": return O.WRONLY | O.CREAT | O.APPEND;
			case "ax": case "xa": return O.WRONLY | O.CREAT | O.APPEND | O.EXCL;
			case "as": case "sa": return O.WRONLY | O.CREAT | O.APPEND | O.SYNC;
			case "a+": return O.RDWR | O.CREAT | O.APPEND;
			case "ax+": case "xa+": return O.RDWR | O.CREAT | O.APPEND | O.EXCL;
			case "as+": case "sa+": return O.RDWR | O.CREAT | O.APPEND | O.SYNC;
		}
		throw argError("ERR_INVALID_ARG_VALUE", `The argument 'flags' is invalid. Received '${String(f)}'`);
	}

	const modeOf = (m: unknown, def: number): number => (typeof m === "string" ? parseInt(m, 8) : typeof m === "number" ? m : def);
	const optsOf = (o: unknown): Record<string, any> => (typeof o === "string" ? { encoding: o } : (o as Record<string, any>) ?? {});
	const toBytes = (d: unknown, enc?: string): Uint8Array => {
		if (typeof d === "string") return Buffer.from(d, (enc ?? "utf8") as BufferEncoding);
		if (ArrayBuffer.isView(d)) return new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
		throw argError("ERR_INVALID_ARG_TYPE", `The "data" argument must be of type string or an instance of Buffer, TypedArray, or DataView. Received ${d === null ? "null" : typeof d}`);
	};
	const asBuffer = (u: Uint8Array) => Buffer.from(u.buffer, u.byteOffset, u.length);
	const fdOf = (fd: unknown): number => {
		if (typeof fd !== "number" || !Number.isInteger(fd) || fd < 0) throw argError("ERR_INVALID_ARG_TYPE", `The "fd" argument must be of type number. Received ${typeof fd}`);
		return fd;
	};

	// -- Stats and Dirent -------------------------------------------------
	const S_IFMT = 0o170000;
	class Stats {
		dev!: number; mode!: number; nlink!: number; uid!: number; gid!: number; rdev!: number; blksize!: number; ino!: number; size!: number; blocks!: number;
		atimeMs!: number; mtimeMs!: number; ctimeMs!: number; birthtimeMs!: number;
		atime!: Date; mtime!: Date; ctime!: Date; birthtime!: Date;
		constructor(r: RawStat) {
			Object.assign(this, r, { birthtimeMs: r.ctimeMs });
			this.atime = new Date(r.atimeMs);
			this.mtime = new Date(r.mtimeMs);
			this.ctime = new Date(r.ctimeMs);
			this.birthtime = new Date(r.ctimeMs);
		}
		#is(t: number) { return (this.mode & S_IFMT) === t; }
		isFile() { return this.#is(0o100000); }
		isDirectory() { return this.#is(0o040000); }
		isSymbolicLink() { return this.#is(0o120000); }
		isBlockDevice() { return this.#is(0o060000); }
		isCharacterDevice() { return this.#is(0o020000); }
		isFIFO() { return this.#is(0o010000); }
		isSocket() { return this.#is(0o140000); }
	}
	const DT = { FIFO: 1, CHR: 2, DIR: 4, BLK: 6, REG: 8, LNK: 10, SOCK: 12 };
	class Dirent {
		name: string;
		parentPath: string;
		type: number;
		constructor(name: string, parentPath: string, type: number) {
			this.name = name;
			this.parentPath = parentPath;
			this.type = type;
		}
		get path() { return this.parentPath; }
		isFile() { return this.type === DT.REG; }
		isDirectory() { return this.type === DT.DIR; }
		isSymbolicLink() { return this.type === DT.LNK; }
		isBlockDevice() { return this.type === DT.BLK; }
		isCharacterDevice() { return this.type === DT.CHR; }
		isFIFO() { return this.type === DT.FIFO; }
		isSocket() { return this.type === DT.SOCK; }
	}

	// -- operations ---------------------------------------------------------
	function* statG(p: unknown, follow: boolean, syscall: string, throwIfNoEntry = true): Gen<Stats | undefined> {
		const path = toPath(p);
		const a: Answer = yield [OP.STAT, new Args().str(path).u8(follow ? 1 : 0).done()];
		if (a.errno === 2 && !throwIfNoEntry) return undefined;
		return new Stats(decodeStat(ck(a, syscall, path)));
	}

	function* openG(p: unknown, flags: unknown, mode: unknown, def = "r"): Gen<number> {
		const path = toPath(p);
		const a: Answer = yield [OP.OPEN, new Args().str(path).u32(flagsOf(flags, def)).u32(modeOf(mode, 0o666)).done()];
		const d = ck(a, "open", path);
		return new DataView(d.buffer, d.byteOffset, 4).getInt32(0, true);
	}

	function* closeG(fd: number): Gen<void> {
		ck(yield [OP.CLOSE, new Args().u32(fd).done()], "close");
	}

	function* readFdG(fd: number, len: number, pos: number): Gen<Uint8Array> {
		return ck(yield [OP.READ, new Args().u32(fd).u32(len).i64(pos).done()], "read");
	}

	function* writeFdG(fd: number, data: Uint8Array, pos: number): Gen<number> {
		let done = 0;
		do {
			const chunk = data.subarray(done, done + WRITE_CHUNK);
			const d = ck(yield [OP.WRITE, new Args().u32(fd).i64(pos < 0 ? -1 : pos + done).bytes(chunk).done()], "write");
			const n = new DataView(d.buffer, d.byteOffset, 4).getUint32(0, true);
			done += n;
			if (n < chunk.length) break;
		} while (done < data.length);
		return done;
	}

	function* readFileG(p: unknown, o: unknown): Gen<string | Buffer> {
		const opts = optsOf(o);
		let bytes: Uint8Array;
		if (typeof p === "number") {
			const parts: Uint8Array[] = [];
			for (;;) {
				const c: Uint8Array = yield* readFdG(p, 60000, -1);
				if (!c.length) break;
				parts.push(c);
			}
			bytes = Buffer.concat(parts);
		} else {
			const path = toPath(p);
			if (opts.flag !== undefined && opts.flag !== "r") {
				const fd: number = yield* openG(path, opts.flag, 0o666);
				try {
					const parts: Uint8Array[] = [];
					for (;;) {
						const c: Uint8Array = yield* readFdG(fd, 60000, -1);
						if (!c.length) break;
						parts.push(c);
					}
					bytes = Buffer.concat(parts);
				} finally {
					yield* closeG(fd);
				}
			} else {
				const a: Answer = yield [OP.READFILE, new Args().str(path).done()];
				if (a.errno === 21) throw fsError(21, "read"); // Node: open() of a directory works, the read fails, with no path
				bytes = ck(a, "open", path);
			}
		}
		const b = asBuffer(bytes);
		return opts.encoding && opts.encoding !== "buffer" ? b.toString(opts.encoding) : b;
	}

	function* writeFileG(p: unknown, data: unknown, o: unknown, def: string): Gen<void> {
		const opts = optsOf(o);
		const bytes = toBytes(data, opts.encoding);
		if (typeof p === "number") {
			yield* writeFdG(p, bytes, -1);
			return;
		}
		const path = toPath(p);
		const flags = flagsOf(opts.flag, def), mode = modeOf(opts.mode, 0o666);
		if (bytes.length + path.length + 16 <= MAX_REQUEST - 64) {
			ck(yield [OP.WRITEFILE, new Args().str(path).u32(flags).u32(mode).bytes(bytes).done()], "open", path);
			return;
		}
		const fd: number = yield* openG(path, flags, mode);
		try {
			yield* writeFdG(fd, bytes, -1);
		} finally {
			yield* closeG(fd);
		}
	}

	function* readdirG(p: unknown, o: unknown): Gen<any[]> {
		const opts = optsOf(o);
		const path = toPath(p);
		const out: any[] = [];
		function* walk(dir: string, rel: string): Gen<void> {
			const ents = decodeDir(ck(yield [OP.READDIR, new Args().str(dir).done()], "scandir", path));
			for (const e of ents) {
				let type = e.type;
				if (opts.withFileTypes && type === 0) {
					const st: Stats = (yield* statG(P.join(dir, e.name), false, "lstat"))!;
					type = st.isDirectory() ? DT.DIR : st.isSymbolicLink() ? DT.LNK : st.isFile() ? DT.REG : 0;
				}
				const name = rel ? `${rel}/${e.name}` : e.name;
				out.push(opts.withFileTypes ? new Dirent(e.name, dir, type) : opts.encoding === "buffer" ? Buffer.from(name) : name);
				if (opts.recursive) {
					let isDir = type === DT.DIR;
					if (type === 0) isDir = !!(yield* statG(P.join(dir, e.name), false, "lstat"))!.isDirectory();
					if (isDir) yield* walk(P.join(dir, e.name), name);
				}
			}
		}
		yield* walk(path, "");
		return out;
	}

	function* mkdirG(p: unknown, o: unknown): Gen<string | undefined> {
		const opts = typeof o === "number" || typeof o === "string" ? { mode: o } : optsOf(o);
		const path = toPath(p), mode = modeOf(opts.mode, 0o777);
		if (!opts.recursive) {
			ck(yield [OP.MKDIR, new Args().str(path).u32(mode).done()], "mkdir", path);
			return undefined;
		}
		let first: string | undefined;
		const todo: string[] = [];
		for (let cur = path; ;) {
			const a: Answer = yield [OP.MKDIR, new Args().str(cur).u32(mode).done()];
			if (!a.errno) {
				first = cur;
				break;
			}
			if (a.errno === 17) {
				const st: Stats | undefined = yield* statG(cur, true, "stat", false);
				if (!st?.isDirectory()) throw fsError(cur === path ? 17 : 20, "mkdir", path);
				break;
			}
			if (a.errno !== 2) throw fsError(a.errno, "mkdir", path);
			todo.push(cur);
			const up = P.dirname(cur);
			if (up === cur) throw fsError(2, "mkdir", path);
			cur = up;
		}
		let created = first;
		while (todo.length) {
			const d = todo.pop()!;
			const a: Answer = yield [OP.MKDIR, new Args().str(d).u32(mode).done()];
			if (a.errno && a.errno !== 17) throw fsError(a.errno, "mkdir", path);
			created ??= d;
		}
		return created;
	}

	function* rmG(p: unknown, o: unknown): Gen<void> {
		const opts = optsOf(o);
		const path = toPath(p);
		const st: Stats | undefined = yield* statG(path, false, "lstat", false);
		if (!st) {
			if (opts.force) return;
			throw fsError(2, "lstat", path);
		}
		if (st.isDirectory()) {
			if (!opts.recursive) throw Object.assign(new Error(`Path is a directory: rm returned EISDIR (is a directory) ${path}`), { code: "ERR_FS_EISDIR", errno: 21, syscall: "rm", path });
			const ls: Answer = yield [OP.READDIR, new Args().str(path).done()];
			if (ls.errno === 2 && opts.force) return; // gone meanwhile (another rm of the same tree)
			for (const e of decodeDir(ck(ls, "rm", path))) yield* rmG(P.join(path, e.name), opts);
			const rd: Answer = yield [OP.RMDIR, new Args().str(path).done()];
			if (!(rd.errno === 2 && opts.force)) ck(rd, "rm", path);
		} else {
			const ul: Answer = yield [OP.UNLINK, new Args().str(path).done()];
			if (!(ul.errno === 2 && opts.force)) ck(ul, "rm", path);
		}
	}

	function* copyFileG(a: unknown, b: unknown, mode?: number): Gen<void> {
		const src = toPath(a, "src"), dst = toPath(b, "dest");
		const st: Stats = (yield* statG(src, true, "copyfile"))!;
		if (mode && (mode & 1)) {
			const x: Stats | undefined = yield* statG(dst, true, "copyfile", false);
			if (x) throw fsError(17, "copyfile", src, dst);
		}
		const data = ck(yield [OP.READFILE, new Args().str(src).done()], "copyfile", src, dst);
		yield* writeFileG(dst, data, { mode: st.mode & 0o7777 }, "w");
	}

	function* rwG(fd: number, buf: Uint8Array, off: number, len: number, pos: number | bigint | null, write: boolean): Gen<number> {
		const position = pos === null || pos === undefined || (typeof pos === "number" && pos < 0) ? -1 : Number(pos);
		if (write) return yield* writeFdG(fd, buf.subarray(off, off + len), position);
		let got = 0;
		while (got < len) {
			const c: Uint8Array = yield* readFdG(fd, len - got, position < 0 ? -1 : position + got);
			buf.set(c, off + got);
			got += c.length;
			if (!c.length || position < 0) break;
		}
		return got;
	}

	function* accessG(p: unknown, mode: unknown): Gen<void> {
		const path = toPath(p);
		ck(yield [OP.ACCESS, new Args().str(path).u32(typeof mode === "number" ? mode : 0).done()], "access", path);
	}

	const two = (op: number, syscall: string) => function* (a: unknown, b: unknown): Gen<void> {
		const x = toPath(a, "oldPath"), y = toPath(b, "newPath");
		ck(yield [op, new Args().str(x).str(y).done()], syscall, x, y);
	};
	const one = (op: number, syscall: string) => function* (a: unknown): Gen<void> {
		const x = toPath(a);
		ck(yield [op, new Args().str(x).done()], syscall, x);
	};
	const strRes = (op: number, syscall: string) => function* (a: unknown, o?: unknown): Gen<string | Buffer> {
		const x = toPath(a);
		const d = ck(yield [op, new Args().str(x).done()], syscall, x);
		const b = asBuffer(d);
		return optsOf(o).encoding === "buffer" ? b : b.toString();
	};

	// The operations by name: generators over the arguments of fs.NAMESync.
	const G: Record<string, (...a: any[]) => Gen<any>> = {
		stat: function* (p: unknown, o: unknown) { return yield* statG(p, true, "stat", optsOf(o).throwIfNoEntry !== false); },
		lstat: function* (p: unknown, o: unknown) { return yield* statG(p, false, "lstat", optsOf(o).throwIfNoEntry !== false); },
		fstat: function* (fd: number) { return new Stats(decodeStat(ck(yield [OP.FSTAT, new Args().u32(fdOf(fd)).done()], "fstat"))); },
		open: function* (p: unknown, f?: unknown, m?: unknown) { return yield* openG(p, f, m); },
		close: function* (fd: number) { yield* closeG(fdOf(fd)); },
		readFile: readFileG,
		writeFile: function* (p, d, o) { yield* writeFileG(p, d, o, "w"); },
		appendFile: function* (p, d, o) { yield* writeFileG(p, d, o, "a"); },
		readdir: readdirG,
		mkdir: mkdirG,
		rm: rmG,
		rmdir: function* (p: unknown, o: unknown) { if (optsOf(o).recursive) yield* rmG(p, { recursive: true }); else yield* one(OP.RMDIR, "rmdir")(p); },
		unlink: one(OP.UNLINK, "unlink"),
		rename: two(OP.RENAME, "rename"),
		link: two(OP.LINK, "link"),
		copyFile: copyFileG,
		readlink: strRes(OP.READLINK, "readlink"),
		realpath: strRes(OP.REALPATH, "realpath"),
		symlink: function* (target: unknown, p: unknown) {
			const t = typeof target === "string" ? target : toPath(target, "target"), x = toPath(p);
			ck(yield [OP.SYMLINK, new Args().str(t).str(x).done()], "symlink", t, x);
		},
		chmod: function* (p: unknown, m: unknown) { const x = toPath(p); ck(yield [OP.CHMOD, new Args().str(x).u32(modeOf(m, 0)).done()], "chmod", x); },
		chown: function* (p: unknown, u: number, g: number) { const x = toPath(p); ck(yield [OP.CHOWN, new Args().str(x).u32(u).u32(g).done()], "chown", x); },
		utimes: function* (p: unknown, at: unknown, mt: unknown) {
			const x = toPath(p);
			const tm = (v: unknown) => { const s = v instanceof Date ? v.getTime() / 1000 : typeof v === "string" ? Number(v) : (v as number); return [Math.floor(s), Math.round((s - Math.floor(s)) * 1e9)]; };
			const [as, an] = tm(at), [ms, mn] = tm(mt);
			ck(yield [OP.UTIMES, new Args().str(x).i64(as!).i64(an!).i64(ms!).i64(mn!).done()], "utime", x);
		},
		truncate: function* (p: unknown, len = 0) { const x = toPath(p); ck(yield [OP.TRUNCATE, new Args().str(x).i64(len).done()], "open", x); },
		ftruncate: function* (fd: number, len = 0) { ck(yield [OP.FTRUNCATE, new Args().u32(fdOf(fd)).i64(len).done()], "ftruncate"); },
		fsync: function* (fd: number) { ck(yield [OP.FSYNC, new Args().u32(fdOf(fd)).done()], "fsync"); },
		fdatasync: function* (fd: number) { ck(yield [OP.FSYNC, new Args().u32(fdOf(fd)).done()], "fdatasync"); },
		access: accessG,
		mkdtemp: function* (prefix: unknown) {
			const x = toPath(prefix, "prefix") + "XXXXXX";
			return asBuffer(ck(yield [OP.MKDTEMP, new Args().str(x).done()], "mkdtemp", x)).toString();
		},
		exists: function* (p: unknown) { try { return !!(yield* statG(p, true, "stat", false)); } catch { return false; } },
	};
	const rd = (fd: number, buffer: any, a?: any, b?: any, c?: any) => {
		let off = 0, len: number, pos: any = null;
		if (a && typeof a === "object") ({ offset: off = 0, length: len = buffer.byteLength - off, position: pos = null } = a);
		else { off = a ?? 0; len = b ?? buffer.byteLength - off; pos = c ?? null; }
		return [fdOf(fd), buffer, off, len, pos] as const;
	};
	const wr = (fd: number, data: any, a?: any, b?: any, c?: any) => {
		if (typeof data === "string") {
			const bytes = Buffer.from(data, (typeof b === "string" ? b : "utf8") as BufferEncoding);
			return [fdOf(fd), bytes, 0, bytes.length, typeof a === "number" ? a : null, data] as const;
		}
		const off = a ?? 0;
		return [fdOf(fd), data, off, b ?? data.byteLength - off, c ?? null, data] as const;
	};

	const fs: Record<string, any> = {};
	const promises: Record<string, any> = {};
	const noSync = new Set(["exists"]);
	for (const [name, g] of Object.entries(G)) {
		if (!noSync.has(name)) fs[`${name}Sync`] = (...a: any[]) => runSync(g(...a));
		fs[name] = (...a: any[]) => {
			const cb = a.pop();
			if (typeof cb !== "function") throw argError("ERR_INVALID_ARG_TYPE", `The "cb" argument must be of type function. Received ${cb === undefined ? "undefined" : typeof cb}`);
			let g2: Gen<any>;
			try {
				g2 = g(...a);
			} catch (e) {
				queueMicrotask(() => cb(e));
				return;
			}
			if (name === "exists") runAsync(g2).then((r) => cb(r), () => cb(false));
			else runAsync(g2).then((r) => cb(null, r), (e) => cb(e));
		};
		if (!noSync.has(name)) promises[name] = (...a: any[]) => { try { return runAsync(g(...a)); } catch (e) { return Promise.reject(e); } };
	}
	fs.existsSync = (p: unknown) => { try { return runSync(G.exists!(p)); } catch { return false; } };
	fs.exists = (p: unknown, cb: (e: boolean) => void) => { runAsync(G.exists!(p)).then(cb, () => cb(false)); };
	fs.realpathSync.native = fs.realpathSync;
	fs.realpath.native = fs.realpath;
	fs.readSync = (...a: Parameters<typeof rd>) => { const [fd, buf, off, len, pos] = rd(...a); return runSync(rwG(fd, buf, off, len, pos, false)); };
	fs.writeSync = (...a: Parameters<typeof wr>) => { const [fd, buf, off, len, pos] = wr(...a); return runSync(rwG(fd, buf, off, len, pos, true)); };
	fs.read = (...a: any[]) => {
		const cb = a.pop();
		const [fd, buf, off, len, pos] = rd(...(a as Parameters<typeof rd>));
		runAsync(rwG(fd, buf, off, len, pos, false)).then((n) => cb(null, n, buf), (e) => cb(e));
	};
	fs.write = (...a: any[]) => {
		const cb = a.pop();
		const [fd, buf, off, len, pos, orig] = wr(...(a as Parameters<typeof wr>));
		runAsync(rwG(fd, buf, off, len, pos, true)).then((n) => cb(null, n, orig), (e) => cb(e));
	};

	// -- promises: FileHandle ---------------------------------------------
	class FileHandle {
		fd: number;
		/** As opened: what changes a file's attributes here goes by its path, so not after a rename. */
		path: unknown;
		constructor(fd: number, path?: unknown) {
			this.fd = fd;
			this.path = path;
		}
		chmod(mode: unknown) { return runAsync(G.chmod!(this.path, mode)); }
		chown(uid: unknown, gid: unknown) { return runAsync(G.chown!(this.path, uid, gid)); }
		utimes(atime: unknown, mtime: unknown) { return runAsync(G.utimes!(this.path, atime, mtime)); }
		read(buf: any, a?: any, b?: any, c?: any) {
			if (buf === undefined) buf = Buffer.alloc(16384);
			const [fd, bb, off, len, pos] = rd(this.fd, buf, a, b, c);
			return runAsync(rwG(fd, bb, off, len, pos, false)).then((n) => ({ bytesRead: n, buffer: buf }));
		}
		write(data: any, a?: any, b?: any, c?: any) {
			const [fd, bb, off, len, pos] = wr(this.fd, data, a, b, c);
			return runAsync(rwG(fd, bb, off, len, pos, true)).then((n) => ({ bytesWritten: n, buffer: data }));
		}
		readFile(o?: unknown) { return runAsync(readFileG(this.fd, o)); }
		writeFile(d: unknown, o?: unknown) { return runAsync(writeFileG(this.fd, d, o, "w")); }
		appendFile(d: unknown, o?: unknown) { return runAsync(writeFileG(this.fd, d, o, "a")); }
		stat() { return runAsync(G.fstat!(this.fd)); }
		truncate(len?: number) { return runAsync(G.ftruncate!(this.fd, len)); }
		sync() { return runAsync(G.fsync!(this.fd)); }
		datasync() { return runAsync(G.fsync!(this.fd)); }
		close() { return runAsync(closeG(this.fd)); }
		[Symbol.asyncDispose]() { return this.close(); }
	}
	promises.open = (p: unknown, f?: unknown, m?: unknown) => runAsync(openG(p, f, m)).then((fd) => new FileHandle(fd, p));
	promises.readFile = (p: unknown, o?: unknown) => (p instanceof FileHandle ? p.readFile(o) : runAsync(readFileG(p, o)));
	promises.writeFile = (p: unknown, d: unknown, o?: unknown) => (p instanceof FileHandle ? p.writeFile(d, o) : runAsync(writeFileG(p, d, o, "w")));
	promises.access = (p: unknown, m?: unknown) => runAsync(accessG(p, m));

	// -- streams ----------------------------------------------------------
	// Old-style constructors, as Node's: graceful-fs calls them on its own objects and subclasses them.
	const ReadStream: any = function (this: any, p: unknown, o?: unknown): any {
		if (!(this instanceof ReadStream)) return new ReadStream(p, o);
		const rs: any = this;
		const opts = optsOf(o);
		const { Readable } = deps;
		let fd: number | undefined = typeof opts.fd === "number" ? opts.fd : undefined;
		let pos = opts.start ?? -1;
		let left = opts.end !== undefined ? opts.end - (opts.start ?? 0) + 1 : Infinity;
		(Readable as any).call(this, {
			highWaterMark: opts.highWaterMark ?? 64 * 1024,
			encoding: opts.encoding,
			read(this: any, size: number) {
				(async () => {
					if (fd === undefined) {
						fd = await runAsync(openG(p, opts.flags ?? "r", opts.mode));
						rs.fd = fd;
						rs.emit("open", fd);
						rs.emit("ready");
					}
					if (left <= 0) return this.push(null);
					const c = await runAsync(readFdG(fd, Math.min(size, left, 60000), pos));
					if (!c.length) return this.push(null);
					if (pos >= 0) pos += c.length;
					left -= c.length;
					rs.bytesRead += c.length;
					this.push(asBuffer(c));
				})().catch((e) => this.destroy(e));
			},
			destroy(err: Error | null, cb: (e?: Error | null) => void) {
				if (fd !== undefined && opts.autoClose !== false) runAsync(closeG(fd)).then(() => cb(err), (e) => cb(err ?? e));
				else cb(err);
			},
		});
		rs.path = typeof p === "string" ? p : undefined;
		rs.bytesRead = 0;
	};
	Object.setPrototypeOf(ReadStream.prototype, deps.Readable.prototype);
	Object.setPrototypeOf(ReadStream, deps.Readable);
	const WriteStream: any = function (this: any, p: unknown, o?: unknown): any {
		if (!(this instanceof WriteStream)) return new WriteStream(p, o);
		const ws: any = this;
		const opts = optsOf(o);
		const { Writable } = deps;
		let fd: number | undefined = typeof opts.fd === "number" ? opts.fd : undefined;
		let pos = opts.start ?? -1;
		(Writable as any).call(this, {
			decodeStrings: true,
			// Opened as Node's is, written to or not: an empty stream still makes the file.
			construct(cb: (e?: Error | null) => void) {
				if (fd !== undefined) return cb();
				runAsync(openG(p, opts.flags ?? "w", opts.mode)).then((opened) => {
					fd = ws.fd = opened;
					cb();
					ws.emit("open", fd);
					ws.emit("ready");
				}, cb);
			},
			write(chunk: Uint8Array, _enc: string, cb: (e?: Error | null) => void) {
				(async () => {
					const n = await runAsync(writeFdG(fd!, chunk, pos));
					if (pos >= 0) pos += n;
					ws.bytesWritten += n;
				})().then(() => cb(), cb);
			},
			final(cb: () => void) { cb(); },
			destroy(err: Error | null, cb: (e?: Error | null) => void) {
				if (fd !== undefined && opts.autoClose !== false) runAsync(closeG(fd)).then(() => cb(err), (e) => cb(err ?? e));
				else cb(err);
			},
		});
		ws.path = typeof p === "string" ? p : undefined;
		ws.bytesWritten = 0;
	};
	Object.setPrototypeOf(WriteStream.prototype, deps.Writable.prototype);
	Object.setPrototypeOf(WriteStream, deps.Writable);
	fs.ReadStream = fs.FileReadStream = ReadStream;
	fs.WriteStream = fs.FileWriteStream = WriteStream;
	fs.createReadStream = (p: unknown, o?: unknown) => new ReadStream(p, o);
	fs.createWriteStream = (p: unknown, o?: unknown) => new WriteStream(p, o);


	// -- glob and cp -----------------------------------------------------------
	const braces = (p: string): string[] => {
		// {a,b/c} may span directories, so it is expanded before the pattern is cut at "/".
		const m = /\{([^{}]*,[^{}]*)\}/.exec(p);
		return m ? m[1]!.split(",").flatMap((x) => braces(p.slice(0, m.index) + x + p.slice(m.index + m[0].length))) : [p];
	};
	function* globG(patterns: unknown, o: unknown): Gen<any[]> {
		const opts = optsOf(o);
		const root = opts.cwd !== undefined ? toPath(opts.cwd, "cwd") : deps.cwd();
		const match = (name: string, pat: string) => (P as any).matchesGlob(name, pat) as boolean;
		const exclude: (rel: string, ent: any) => boolean = typeof opts.exclude === "function" ? (rel, ent) => !!opts.exclude(opts.withFileTypes ? ent : rel)
			: Array.isArray(opts.exclude) ? (rel) => opts.exclude.some((x: string) => match(rel, x)) : () => false;
		const found = new Map<string, any>();
		const seen = new Set<string>();
		function* list(dir: string): Gen<Array<{ type: number; name: string }>> {
			const a: Answer = yield [OP.READDIR, new Args().str(dir).done()];
			return a.errno ? [] : decodeDir(a.data);
		}
		function* walk(dir: string, rel: string, segs: string[], i: number): Gen<void> {
			const key = `${dir}\0${segs.join("/")}\0${i}`;
			if (seen.has(key)) return;
			seen.add(key);
			const seg = segs[i]!, last = i === segs.length - 1;
			const emit = (name: string, type: number) => {
				const r = name === "." ? "." : rel ? `${rel}/${name}` : name;
				const ent = new Dirent(name, dir, type);
				if (!exclude(r, ent)) found.set(r, opts.withFileTypes ? ent : r);
			};
			const down = function* (name: string): Gen<void> {
				const r = rel ? `${rel}/${name}` : name;
				if (!exclude(r, new Dirent(name, dir, DT.DIR))) yield* walk(P.join(dir, name), r, segs, i + 1);
			};
			if (seg === "**") {
				if (!last) yield* walk(dir, rel, segs, i + 1);
				else if (!exclude(rel || ".", new Dirent(P.basename(dir), P.dirname(dir), DT.DIR))) {
					// "a/**" matches "a" itself too.
					found.set(rel || ".", opts.withFileTypes ? new Dirent(P.basename(dir), P.dirname(dir), DT.DIR) : rel || ".");
				}
				for (const e of yield* list(dir)) {
					if (e.name.startsWith(".")) continue;
					const r = rel ? `${rel}/${e.name}` : e.name;
					if (last) emit(e.name, e.type);
					if (e.type === DT.DIR && !exclude(r, new Dirent(e.name, dir, e.type))) yield* walk(P.join(dir, e.name), r, segs, i);
				}
			} else if (!/[*?[\]()!+@]/.test(seg)) {
				const st: Stats | undefined = yield* safeStat(P.join(dir, seg));
				if (!st) return;
				if (last) emit(seg, st.isDirectory() ? DT.DIR : st.isSymbolicLink() ? DT.LNK : DT.REG);
				else yield* down(seg);
			} else {
				for (const e of yield* list(dir)) {
					if (!match(e.name, seg)) continue;
					if (last) emit(e.name, e.type);
					else if (e.type === DT.DIR || e.type === DT.LNK) yield* down(e.name);
				}
			}
		}
		for (const pat of (Array.isArray(patterns) ? patterns : [patterns]).flatMap((x) => braces(String(x)))) {
			const abs = pat.startsWith("/");
			const segs = pat.split("/").filter((x) => x !== "" && x !== ".");
			if (segs.length) yield* walk(abs ? "/" : root, abs ? "/" : "", segs, 0);
		}
		return [...found].map(([k, v]) => (typeof v === "string" ? k.replace(/^\/\//, "/") : v));
	}
	function* safeStat(path: string): Gen<Stats | undefined> {
		const a: Answer = yield [OP.STAT, new Args().str(path).u8(0).done()];
		return a.errno ? undefined : new Stats(decodeStat(a.data));
	}
	function* cpG(a: unknown, b: unknown, o: unknown): Gen<void> {
		const opts = optsOf(o);
		const src = toPath(a, "src"), dst = toPath(b, "dest");
		if (opts.filter && !opts.filter(src, dst)) return;
		const st: Stats = (yield* statG(src, !!opts.dereference, "lstat"))!;
		const old: Stats | undefined = yield* safeStat(dst);
		if (st.isDirectory()) {
			if (!opts.recursive) throw Object.assign(new Error(`Recursive option is required to copy a directory: ${src}`), { code: "ERR_FS_EISDIR" });
			if (!old) yield* mkdirG(dst, { recursive: true, mode: st.mode & 0o7777 });
			for (const e of decodeDir(ck(yield [OP.READDIR, new Args().str(src).done()], "scandir", src))) yield* cpG(P.join(src, e.name), P.join(dst, e.name), opts);
			return;
		}
		if (old) {
			if (opts.force === false) {
				if (opts.errorOnExist) throw fsError(17, "cp", dst);
				return;
			}
			ck(yield [OP.UNLINK, new Args().str(dst).done()], "unlink", dst);
		} else yield* mkdirG(P.dirname(dst), { recursive: true });
		if (st.isSymbolicLink()) {
			const t = asBuffer(ck(yield [OP.READLINK, new Args().str(src).done()], "readlink", src)).toString();
			ck(yield [OP.SYMLINK, new Args().str(P.resolve(P.dirname(src), t)).str(dst).done()], "symlink", t, dst);
		} else yield* copyFileG(src, dst);
	}
	fs.globSync = (p: unknown, o?: unknown) => runSync(globG(p, o));
	fs.glob = (p: unknown, o: any, cb?: any) => {
		if (typeof o === "function") [cb, o] = [o, undefined];
		runAsync(globG(p, o)).then((r) => cb(null, r), (e) => cb(e));
	};
	promises.glob = async function* (p: unknown, o?: unknown) { yield* await runAsync(globG(p, o)); };
	fs.cpSync = (a: unknown, b: unknown, o?: unknown) => runSync(cpG(a, b, o));
	fs.cp = (a: unknown, b: unknown, o: any, cb?: any) => {
		if (typeof o === "function") [cb, o] = [o, undefined];
		runAsync(cpG(a, b, o)).then(() => cb(null), (e) => cb(e));
	};
	promises.cp = (a: unknown, b: unknown, o?: unknown) => runAsync(cpG(a, b, o));
	fs.openAsBlob = async (p: unknown, o?: { type?: string }) => new Blob([await runAsync(readFileG(p, undefined)) as Uint8Array<ArrayBuffer>], { type: o?.type ?? "" });

	// -- watchFile: by looking, as libuv's does -------------------------------
	const watched = new Map<string, { listeners: Set<Function>; timer: any; watcher: any }>();
	const gone = () => ({ dev: 0, ino: 0, mode: 0, nlink: 0, uid: 0, gid: 0, rdev: 0, size: 0, blksize: 0, blocks: 0, atimeMs: 0, mtimeMs: 0, ctimeMs: 0, birthtimeMs: 0, atime: new Date(0), mtime: new Date(0), ctime: new Date(0), birthtime: new Date(0), isFile: () => false, isDirectory: () => false, isSymbolicLink: () => false });
	fs.watchFile = (p: unknown, o: any, listener?: any) => {
		if (typeof o === "function") [listener, o] = [o, undefined];
		const key = String(p);
		let entry = watched.get(key);
		if (!entry) {
			let previous: any, busy = false;
			const listeners = new Set<Function>();
			const look = () => {
				if (busy) return;
				busy = true;
				runAsync(G.stat!(p)).catch(gone).then((now: any) => {
					busy = false;
					const first = previous === undefined;
					const changed = !first && (now.mtimeMs !== previous.mtimeMs || now.size !== previous.size || now.ino !== previous.ino || now.mode !== previous.mode);
					// A file that is not there is told once at the start, as Node does.
					if (changed || (first && now.mtimeMs === 0)) for (const l of listeners) l(now, previous ?? now);
					previous = now;
				});
			};
			const timer: any = setInterval(look, o?.interval ?? 5007);
			if (o?.persistent === false) timer.unref?.();
			const watcher = { ref: () => (timer.ref?.(), watcher), unref: () => (timer.unref?.(), watcher) };
			watched.set(key, (entry = { listeners, timer, watcher }));
			look();
		}
		entry.listeners.add(listener);
		return entry.watcher;
	};
	fs.unwatchFile = (p: unknown, listener?: Function) => {
		const entry = watched.get(String(p));
		if (!entry) return;
		if (listener) entry.listeners.delete(listener);
		else entry.listeners.clear();
		if (entry.listeners.size) return;
		clearInterval(entry.timer);
		watched.delete(String(p));
	};

	// -- the rest ---------------------------------------------------------
	const unsupported = (name: string) => () => {
		throw Object.assign(new Error(`ENOSYS: function not implemented, ${name} (fs.${name} is not supported by nodecompat yet)`), { code: "ENOSYS", errno: -38, syscall: name });
	};
	for (const n of ["watch", "opendir", "opendirSync", "statfs", "statfsSync", "readv", "readvSync", "writev", "writevSync", "lchown", "lchownSync", "lutimes", "lutimesSync", "fchmod", "fchmodSync", "fchown", "fchownSync", "futimes", "futimesSync"]) fs[n] ??= unsupported(n);
	// Named in fs/promises too, for the ES modules that import them where there is no host module to take names from.
	for (const n of ["lutimes", "statfs", "opendir"]) promises[n] ??= async () => unsupported(n)();

	fs.constants = {
		UV_FS_SYMLINK_DIR: 1, UV_FS_SYMLINK_JUNCTION: 2,
		O_RDONLY: O.RDONLY, O_WRONLY: O.WRONLY, O_RDWR: O.RDWR, UV_DIRENT_UNKNOWN: 0, UV_DIRENT_FILE: 1, UV_DIRENT_DIR: 2, UV_DIRENT_LINK: 3, UV_DIRENT_FIFO: 4, UV_DIRENT_SOCKET: 5, UV_DIRENT_CHAR: 6, UV_DIRENT_BLOCK: 7,
		EXTENSIONLESS_FORMAT_JAVASCRIPT: 0, EXTENSIONLESS_FORMAT_WASM: 1,
		S_IFMT: 0o170000, S_IFREG: 0o100000, S_IFDIR: 0o040000, S_IFCHR: 0o020000, S_IFBLK: 0o060000, S_IFIFO: 0o010000, S_IFLNK: 0o120000, S_IFSOCK: 0o140000,
		O_CREAT: O.CREAT, O_EXCL: O.EXCL, UV_FS_O_FILEMAP: 0, O_NOCTTY: O.NOCTTY, O_TRUNC: O.TRUNC, O_APPEND: O.APPEND, O_DIRECTORY: O.DIRECTORY,
		O_NOATIME: O.NOATIME, O_NOFOLLOW: O.NOFOLLOW, O_SYNC: O.SYNC, O_DSYNC: O.DSYNC, O_DIRECT: O.DIRECT, O_NONBLOCK: O.NONBLOCK,
		S_IRWXU: 0o700, S_IRUSR: 0o400, S_IWUSR: 0o200, S_IXUSR: 0o100, S_IRWXG: 0o70, S_IRGRP: 0o40, S_IWGRP: 0o20, S_IXGRP: 0o10, S_IRWXO: 7, S_IROTH: 4, S_IWOTH: 2, S_IXOTH: 1,
		F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1, UV_FS_COPYFILE_EXCL: 1, COPYFILE_EXCL: 1, UV_FS_COPYFILE_FICLONE: 2, COPYFILE_FICLONE: 2, UV_FS_COPYFILE_FICLONE_FORCE: 4, COPYFILE_FICLONE_FORCE: 4,
	};
	fs.F_OK = 0; fs.R_OK = 4; fs.W_OK = 2; fs.X_OK = 1;
	fs.Stats = Stats;
	fs.Dirent = Dirent;
	promises.constants = fs.constants;
	fs.promises = promises;
	return { fs, promises, fsError };
}
