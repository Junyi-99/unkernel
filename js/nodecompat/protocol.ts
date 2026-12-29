// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The file system service of the guest's kwcmd (guest/src/kwcmd.c
// fs_request(), protocol version 3) as the runtime in the worker uses it:
// op numbers, the arguments' encoding and the answers' decoding. The host
// side (host.ts) does not look inside; it only carries the bytes.
//
// Integers are little-endian; `str` is a u32 length and the bytes.

export const OP = {
	STAT: 1, // str path, u8 follow -> stat
	FSTAT: 2, // i32 fd -> stat
	OPEN: 3, // str path, i32 flags, u32 mode -> i32 fd
	CLOSE: 4, // i32 fd
	READ: 5, // i32 fd, u32 len, i64 pos (-1: the file's offset) -> bytes
	WRITE: 6, // i32 fd, i64 pos, bytes -> u32 n
	READDIR: 7, // str path -> (u8 d_type, str name)*
	MKDIR: 8, // str path, u32 mode
	RMDIR: 9, // str path
	UNLINK: 10, // str path
	RENAME: 11, // str from, str to
	READLINK: 12, // str path -> bytes
	SYMLINK: 13, // str target, str path
	REALPATH: 14, // str path -> bytes
	CHMOD: 15, // str path, u32 mode
	UTIMES: 16, // str path, i64 atime_s, i64 atime_ns, i64 mtime_s, i64 mtime_ns
	FTRUNCATE: 17, // i32 fd, i64 len
	FSYNC: 18, // i32 fd
	ACCESS: 19, // str path, i32 mode
	MKDTEMP: 20, // str template -> bytes path
	READFILE: 21, // str path -> bytes
	WRITEFILE: 22, // str path, i32 flags, u32 mode, bytes
	LINK: 23, // str existing, str new
	CHOWN: 24, // str path, u32 uid, u32 gid
	TRUNCATE: 25, // str path, i64 len
	CHDIR: 26, // str path: the guest process's working directory
	// 27 to 31: svc.ts's.
	FCHMOD: 32, // i32 fd, u32 mode
	FCHOWN: 33, // i32 fd, u32 uid, u32 gid
	LCHOWN: 34, // str path, u32 uid, u32 gid
	FUTIMES: 35, // i32 fd, i64 atime_s, atime_ns, mtime_s, mtime_ns
	LUTIMES: 36, // str path, the same
	STATFS: 37, // str path -> u64 type, bsize, frsize, blocks, bfree, bavail, files, ffree
	FDATASYNC: 38, // i32 fd
} as const;

/** The most one request carries (a frame is 65535 bytes, 6 of them the id and op). */
export const MAX_REQUEST = 0xffff - 6;
/** Data per WRITE / WRITEFILE request, leaving room for the arguments (a path is up to 4096 bytes). */
export const WRITE_CHUNK = 56 * 1024;

/**
 * Hands over the first item at once, and what is added after it in the same
 * turn (its promises' callbacks included) together at the end of that turn:
 * file system requests, and answers, cross between threads in fewer messages.
 * The first does not wait, since the program may go on to compute for long,
 * and the guest can work meanwhile. `flush` hands over what waits now.
 */
export function gather<T>(deliver: (items: T[]) => void): { add(item: T): void; flush(): void } {
	// Microtasks to pass with nothing added: one request's answer reaches a program's callback, and that its next request, in fewer.
	const QUIET = 16;
	let items: T[] = [];
	let left = 0;
	const flush = () => {
		if (!items.length) return;
		const all = items;
		items = [];
		deliver(all);
	};
	const look = () => {
		if (--left > 0) queue(look);
		else flush();
	};
	return {
		add(item) {
			const idle = left <= 0;
			left = QUIET;
			if (idle) {
				deliver([item]);
				queue(look);
			} else items.push(item);
		},
		flush,
	};
}
// The platform's own: a program may replace the global.
const queue = globalThis.queueMicrotask.bind(globalThis);

/** Linux errno numbers (asm-generic) to names and Node's messages. */
export const ERRNO: Readonly<Record<number, [string, string]>> = {
	1: ["EPERM", "operation not permitted"],
	2: ["ENOENT", "no such file or directory"],
	4: ["EINTR", "interrupted system call"],
	5: ["EIO", "i/o error"],
	9: ["EBADF", "bad file descriptor"],
	11: ["EAGAIN", "resource temporarily unavailable"],
	12: ["ENOMEM", "not enough memory"],
	13: ["EACCES", "permission denied"],
	16: ["EBUSY", "resource busy or locked"],
	17: ["EEXIST", "file already exists"],
	18: ["EXDEV", "cross-device link not permitted"],
	19: ["ENODEV", "no such device"],
	20: ["ENOTDIR", "not a directory"],
	21: ["EISDIR", "illegal operation on a directory"],
	22: ["EINVAL", "invalid argument"],
	23: ["ENFILE", "file table overflow"],
	24: ["EMFILE", "too many open files"],
	26: ["ETXTBSY", "text file is busy"],
	27: ["EFBIG", "file too large"],
	28: ["ENOSPC", "no space left on device"],
	29: ["ESPIPE", "invalid seek"],
	30: ["EROFS", "read-only file system"],
	31: ["EMLINK", "too many links"],
	32: ["EPIPE", "broken pipe"],
	36: ["ENAMETOOLONG", "name too long"],
	38: ["ENOSYS", "function not implemented"],
	39: ["ENOTEMPTY", "directory not empty"],
	40: ["ELOOP", "too many symbolic links encountered"],
	95: ["ENOTSUP", "operation not supported on socket"],
};

/** Linux aarch64 open(2) flags: these differ from x86-64's (O_DIRECTORY, O_NOFOLLOW), so fs.constants here are these, not the host's. */
export const O = {
	RDONLY: 0, WRONLY: 1, RDWR: 2, CREAT: 0o100, EXCL: 0o200, NOCTTY: 0o400, TRUNC: 0o1000, APPEND: 0o2000,
	NONBLOCK: 0o4000, DSYNC: 0o10000, SYNC: 0o4010000, DIRECT: 0o200000, DIRECTORY: 0o40000, NOFOLLOW: 0o100000, NOATIME: 0o1000000,
} as const;

const { apply } = Reflect;
const byteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), "byteLength")!.get!;
/** The bytes of a typed array, as C++ has them: `length` and `byteLength` are the prototype's, which is the program's to change. */
export const sizeOf = (a: ArrayBufferView): number => apply(byteLength, a, []);

const encoder = new TextEncoder();
/** A string's bytes, for output: Buffer.from() asks the array's prototype for its size, which is the program's to change. */
export const utf8: (s: string) => Uint8Array = encoder.encode.bind(encoder);

/** Builds a request's arguments. */
export class Args {
	#parts: Uint8Array[] = [];
	#enc = new TextEncoder();
	u8(v: number): this {
		this.#parts.push(Uint8Array.of(v));
		return this;
	}
	u32(v: number): this {
		const b = new Uint8Array(4);
		new DataView(b.buffer).setUint32(0, v >>> 0, true);
		this.#parts.push(b);
		return this;
	}
	i64(v: number): this {
		const b = new Uint8Array(8);
		new DataView(b.buffer).setBigInt64(0, BigInt(Math.trunc(v)), true);
		this.#parts.push(b);
		return this;
	}
	/** Text, or bytes that need not be (a path given as a Buffer). */
	str(v: string | Uint8Array): this {
		const e = typeof v === "string" ? this.#enc.encode(v) : v;
		this.u32(sizeOf(e));
		this.#parts.push(e);
		return this;
	}
	bytes(v: Uint8Array): this {
		this.#parts.push(v);
		return this;
	}
	done(): Uint8Array {
		const n = this.#parts.reduce((a, p) => a + sizeOf(p), 0);
		const out = new Uint8Array(n);
		let o = 0;
		// Not by an iterator: a program may take Array's away, and still prints with this.
		this.#parts.forEach((p) => {
			out.set(p, o);
			o += sizeOf(p);
		});
		return out;
	}
}

export interface RawStat {
	mode: number; uid: number; gid: number; blksize: number;
	dev: number; ino: number; nlink: number; rdev: number; size: number; blocks: number;
	atimeMs: number; mtimeMs: number; ctimeMs: number;
}

export function decodeStat(b: Uint8Array): RawStat {
	const d = new DataView(b.buffer, b.byteOffset, b.length);
	const u64 = (o: number) => Number(d.getBigUint64(o, true));
	const ms = (o: number) => Number(d.getBigInt64(o, true)) * 1000 + Number(d.getBigInt64(o + 8, true)) / 1e6;
	return {
		mode: d.getUint32(0, true), uid: d.getUint32(4, true), gid: d.getUint32(8, true), blksize: d.getUint32(12, true),
		dev: u64(16), ino: u64(24), nlink: u64(32), rdev: u64(40), size: u64(48), blocks: u64(56),
		atimeMs: ms(64), mtimeMs: ms(80), ctimeMs: ms(96),
	};
}

export function decodeDir(b: Uint8Array): Array<{ type: number; name: string }> {
	const d = new DataView(b.buffer, b.byteOffset, b.length);
	const dec = new TextDecoder();
	const out: Array<{ type: number; name: string }> = [];
	for (let o = 0; o < b.length;) {
		const type = b[o]!;
		const n = d.getUint32(o + 1, true);
		out.push({ type, name: dec.decode(b.subarray(o + 5, o + 5 + n)) });
		o += 5 + n;
	}
	return out;
}
