// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// internalBinding('zlib') in JavaScript, for lib/zlib.js: deflate, gzip and
// the raw form, synchronous and streaming, which the browser's own
// CompressionStream cannot be both. Inflate (RFC 1951) is a generator that
// stops where its input does. Deflate writes fixed Huffman blocks (or stored
// ones), so it compresses less than zlib. No Brotli, no Zstandard.

export const ZLIB_CONSTANTS = {
	Z_NO_FLUSH: 0, Z_PARTIAL_FLUSH: 1, Z_SYNC_FLUSH: 2, Z_FULL_FLUSH: 3, Z_FINISH: 4, Z_BLOCK: 5,
	Z_OK: 0, Z_STREAM_END: 1, Z_NEED_DICT: 2, Z_ERRNO: -1, Z_STREAM_ERROR: -2, Z_DATA_ERROR: -3, Z_MEM_ERROR: -4, Z_BUF_ERROR: -5, Z_VERSION_ERROR: -6,
	Z_NO_COMPRESSION: 0, Z_BEST_SPEED: 1, Z_BEST_COMPRESSION: 9, Z_DEFAULT_COMPRESSION: -1,
	Z_FILTERED: 1, Z_HUFFMAN_ONLY: 2, Z_RLE: 3, Z_FIXED: 4, Z_DEFAULT_STRATEGY: 0, ZLIB_VERNUM: 4865,
	DEFLATE: 1, INFLATE: 2, GZIP: 3, GUNZIP: 4, DEFLATERAW: 5, INFLATERAW: 6, UNZIP: 7, BROTLI_DECODE: 8, BROTLI_ENCODE: 9, ZSTD_COMPRESS: 10, ZSTD_DECOMPRESS: 11,
	Z_MIN_WINDOWBITS: 8, Z_MAX_WINDOWBITS: 15, Z_DEFAULT_WINDOWBITS: 15, Z_MIN_CHUNK: 64, Z_MAX_CHUNK: Infinity, Z_DEFAULT_CHUNK: 16384,
	Z_MIN_MEMLEVEL: 1, Z_MAX_MEMLEVEL: 9, Z_DEFAULT_MEMLEVEL: 8, Z_MIN_LEVEL: -1, Z_MAX_LEVEL: 9, Z_DEFAULT_LEVEL: -1,
	// lib sizes its parameter arrays from these as it loads.
	BROTLI_OPERATION_PROCESS: 0, BROTLI_OPERATION_FLUSH: 1, BROTLI_OPERATION_FINISH: 2, BROTLI_OPERATION_EMIT_METADATA: 3, BROTLI_PARAM_MODE: 0, BROTLI_DECODER_PARAM_DISABLE_RING_BUFFER_REALLOCATION: 0,
	ZSTD_e_continue: 0, ZSTD_e_flush: 1, ZSTD_e_end: 2, ZSTD_c_compressionLevel: 100, ZSTD_d_windowLogMax: 100,
};
const { DEFLATE, GZIP, DEFLATERAW, INFLATE, GUNZIP, INFLATERAW, UNZIP, Z_NO_FLUSH, Z_FULL_FLUSH, Z_FINISH } = ZLIB_CONSTANTS;

const CRC = Int32Array.from({ length: 256 }, (_, n) => {
	let c = n;
	for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
	return c;
});
export function crc32(data: Uint8Array, value = 0): number {
	let c = ~value;
	for (let i = 0; i < data.length; i++) c = CRC[(c ^ data[i]!) & 255]! ^ (c >>> 8);
	return ~c >>> 0;
}
function adler32(data: Uint8Array, value = 1): number {
	let a = value & 0xffff, b = value >>> 16;
	for (let i = 0; i < data.length; ) {
		for (const end = Math.min(data.length, i + 5552); i < end; i++) b += a += data[i]!;
		a %= 65521;
		b %= 65521;
	}
	return ((b << 16) | a) >>> 0;
}

class ZlibError extends Error {
	errno: number;
	code: string;
	constructor(message: string, errno = -3, code = "Z_DATA_ERROR") {
		super(message);
		this.errno = errno;
		this.code = code;
	}
}

/** Output not yet taken, after the 32 KiB that a back-reference may reach into. */
class Window {
	buf = new Uint8Array(1 << 17);
	len = 0;
	taken = 0;
	/** Bytes no longer kept: a position that stays is dropped + an index. */
	dropped = 0;
	/** Called before data is dropped. */
	before?: () => void;
	room(n: number): void {
		if (this.len + n <= this.buf.length) return;
		this.before?.();
		const drop = Math.max(0, Math.min(this.taken, this.len - 32768));
		const keep = this.len - drop;
		const next = keep + n > this.buf.length / 2 ? new Uint8Array(Math.max(this.buf.length * 2, keep + n)) : this.buf;
		next.set(this.buf.subarray(drop, this.len));
		this.buf = next;
		this.len = keep;
		this.taken -= drop;
		this.dropped += drop;
	}
	take(out: Uint8Array): number {
		const n = Math.min(out.length, this.len - this.taken);
		out.set(this.buf.subarray(this.taken, this.taken + n));
		this.taken += n;
		return n;
	}
}

// -- inflate ---------------------------------------------------------------

/** Indexed by the next bits as they come: symbol << 4 | length. */
interface Table { bits: number; codes: Int32Array }
function table(lengths: ArrayLike<number>): Table {
	let bits = 1;
	for (let i = 0; i < lengths.length; i++) bits = Math.max(bits, lengths[i]!);
	const count = new Int32Array(16), next = new Int32Array(16);
	for (let i = 0; i < lengths.length; i++) count[lengths[i]!]!++;
	count[0] = 0;
	for (let n = 1, code = 0; n < 16; n++) next[n] = code = (code + count[n - 1]!) << 1;
	const codes = new Int32Array(1 << bits);
	for (let symbol = 0; symbol < lengths.length; symbol++) {
		const n = lengths[symbol]!;
		if (!n) continue;
		let code = next[n]!++, reversed = 0;
		for (let i = 0; i < n; i++, code >>= 1) reversed = (reversed << 1) | (code & 1);
		for (let i = reversed; i < 1 << bits; i += 1 << n) codes[i] = (symbol << 4) | n;
	}
	return { bits, codes };
}

const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_EXTRA = LENGTH_BASE.map((_, i) => (i < 8 || i === 28 ? 0 : (i >> 2) - 1));
const DIST_EXTRA = Array.from({ length: 30 }, (_, i) => (i < 4 ? 0 : (i >> 1) - 1));
const DIST_BASE = DIST_EXTRA.map((_, i) => (i < 4 ? i + 1 : ((2 + (i & 1)) << ((i >> 1) - 1)) + 1));
const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const FIXED_LITERALS = Uint8Array.from({ length: 288 }, (_, i) => (i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8));
const FIXED = [table(FIXED_LITERALS), table(new Uint8Array(30).fill(5))] as const;

class Reader {
	input: Uint8Array = new Uint8Array(0);
	at = 0;
	hold = 0;
	count = 0;
	/** The next n <= 16 bits; waits for input. */
	*bits(n: number): Generator<void, number> {
		while (this.count < n) {
			while (this.at >= this.input.length) yield;
			this.hold |= this.input[this.at++]! << this.count;
			this.count += 8;
		}
		const v = this.hold & ((1 << n) - 1);
		this.hold >>>= n;
		this.count -= n;
		return v;
	}
	*symbol(t: Table): Generator<void, number> {
		for (;;) {
			while (this.count < t.bits && this.at < this.input.length) {
				this.hold |= this.input[this.at++]! << this.count;
				this.count += 8;
			}
			const e = t.codes[this.hold & ((1 << t.bits) - 1)]!;
			const n = e & 15;
			if (n && n <= this.count) {
				this.hold >>>= n;
				this.count -= n;
				return e >> 4;
			}
			if (this.count >= t.bits) throw new ZlibError("invalid code");
			yield;
		}
	}
	align(): void {
		this.hold >>>= this.count & 7;
		this.count &= ~7;
	}
	/** Whether more bytes are there now. */
	more(): boolean {
		return this.count >= 8 || this.at < this.input.length;
	}
}

/**
 * Decodes symbols of a block while the input surely holds the next one whole:
 * what inflateBody() does a symbol at a time, without its generators. Returns
 * whether the block ended; if not, inflateBody() goes on from here.
 */
function inflateFast(r: Reader, w: Window, literals: Table, distances: Table): boolean {
	const { input } = r;
	const lcodes = literals.codes, lmask = (1 << literals.bits) - 1;
	const dcodes = distances.codes, dmask = (1 << distances.bits) - 1;
	// A length and distance take 48 bits at most, so 6 bytes, and each of the two fills reads up to 4.
	const end = input.length - 8;
	let { at, hold, count } = r;
	let { buf, len } = w;
	let size = buf.length - 258;
	let ended = false;
	while (at <= end) {
		if (len > size) {
			w.len = len;
			w.room(258);
			({ buf, len } = w);
			size = buf.length - 258;
		}
		while (count <= 24) {
			hold |= input[at++]! << count;
			count += 8;
		}
		let e = lcodes[hold & lmask]!;
		let n = e & 15;
		if (!n) throw new ZlibError("invalid code");
		hold >>>= n;
		count -= n;
		const s = e >> 4;
		if (s < 256) {
			buf[len++] = s;
			continue;
		}
		if (s === 256) {
			ended = true;
			break;
		}
		if (s > 285) throw new ZlibError("invalid literal/length code");
		n = LENGTH_EXTRA[s - 257]!;
		let length = LENGTH_BASE[s - 257]! + (hold & ((1 << n) - 1));
		hold >>>= n;
		count -= n;
		while (count <= 24) {
			hold |= input[at++]! << count;
			count += 8;
		}
		e = dcodes[hold & dmask]!;
		n = e & 15;
		if (!n) throw new ZlibError("invalid code");
		hold >>>= n;
		count -= n;
		const d = e >> 4;
		if (d > 29) throw new ZlibError("invalid distance code");
		n = DIST_EXTRA[d]!;
		if (count < n) {
			hold |= input[at++]! << count;
			count += 8;
		}
		const distance = DIST_BASE[d]! + (hold & ((1 << n) - 1));
		hold >>>= n;
		count -= n;
		if (distance > len) throw new ZlibError("invalid distance too far back");
		for (let from = len - distance; length--; ) buf[len++] = buf[from++]!;
	}
	r.at = at;
	r.hold = hold;
	r.count = count;
	w.len = len;
	return ended;
}

function* inflateBody(r: Reader, w: Window): Generator<void, void> {
	let last = 0;
	while (!last) {
		last = yield* r.bits(1);
		const type = yield* r.bits(2);
		if (type === 0) {
			r.align();
			const n = yield* r.bits(16);
			if ((n ^ 0xffff) !== (yield* r.bits(16))) throw new ZlibError("invalid stored block lengths");
			w.room(n);
			for (let i = 0; i < n; i++) {
				// Not `w.buf[w.len++] = yield* ...`: that counts the byte before it is there.
				const byte = yield* r.bits(8);
				w.buf[w.len++] = byte;
			}
			continue;
		}
		if (type === 3) throw new ZlibError("invalid block type");
		let literals: Table, distances: Table;
		if (type === 1) [literals, distances] = FIXED;
		else {
			const nl = (yield* r.bits(5)) + 257, nd = (yield* r.bits(5)) + 1, nc = (yield* r.bits(4)) + 4;
			const code = new Uint8Array(19);
			for (let i = 0; i < nc; i++) code[ORDER[i]!] = yield* r.bits(3);
			const codes = table(code);
			const lengths = new Uint8Array(nl + nd);
			for (let i = 0; i < lengths.length; ) {
				const s = yield* r.symbol(codes);
				if (s < 16) {
					lengths[i++] = s;
					continue;
				}
				if (s === 16 && !i) throw new ZlibError("invalid bit length repeat");
				const value = s === 16 ? lengths[i - 1]! : 0;
				let n = s === 16 ? 3 + (yield* r.bits(2)) : s === 17 ? 3 + (yield* r.bits(3)) : 11 + (yield* r.bits(7));
				if (i + n > lengths.length) throw new ZlibError("invalid bit length repeat");
				while (n--) lengths[i++] = value;
			}
			literals = table(lengths.subarray(0, nl));
			distances = table(lengths.subarray(nl));
		}
		for (;;) {
			if (r.input.length - r.at >= 8 && inflateFast(r, w, literals, distances)) break;
			const s = yield* r.symbol(literals);
			if (s < 256) {
				w.room(1);
				w.buf[w.len++] = s;
				continue;
			}
			if (s === 256) break;
			if (s > 285) throw new ZlibError("invalid literal/length code");
			let n = LENGTH_BASE[s - 257]! + (yield* r.bits(LENGTH_EXTRA[s - 257]!));
			const d = yield* r.symbol(distances);
			if (d > 29) throw new ZlibError("invalid distance code");
			const distance = DIST_BASE[d]! + (yield* r.bits(DIST_EXTRA[d]!));
			w.room(n);
			if (distance > w.len) throw new ZlibError("invalid distance too far back");
			for (let from = w.len - distance; n--; ) w.buf[w.len++] = w.buf[from++]!;
		}
	}
}

class Inflate {
	r = new Reader();
	w = new Window();
	ended = false;
	#run: Generator<void, void>;
	/** The checksum so far, of output up to the position #summed. */
	#check = 0;
	#summed = 0;
	#size = 0;
	#sum: ((data: Uint8Array, value: number) => number) | undefined;

	constructor(mode: number, dictionary?: Uint8Array) {
		this.w.before = () => this.#catchUp();
		if (dictionary && mode === INFLATERAW) this.#preload(dictionary);
		this.#run = this.#stream(mode, dictionary);
	}
	#preload(d: Uint8Array): void {
		const tail = d.subarray(Math.max(0, d.length - 32768));
		this.w.room(tail.length);
		this.w.buf.set(tail, this.w.len);
		this.w.len = this.w.taken = this.w.len + tail.length;
		this.#summed = this.w.dropped + this.w.len;
	}
	/** Add what was written since to the checksum, before the window drops it. */
	#catchUp(): void {
		const from = this.#summed - this.w.dropped;
		if (this.#sum && this.w.len > from) {
			const data = this.w.buf.subarray(from, this.w.len);
			this.#check = this.#sum(data, this.#check);
			this.#size += data.length;
		}
		this.#summed = this.w.dropped + this.w.len;
	}
	*#stream(mode: number, dictionary?: Uint8Array): Generator<void, void> {
		const r = this.r;
		for (let member = 0; ; member++) {
			let gzip = mode === GUNZIP;
			let first = 0;
			if (mode !== INFLATERAW) {
				first = yield* r.bits(8);
				if (mode === UNZIP) gzip = first === 0x1f;
				const second = yield* r.bits(8);
				if (gzip) {
					if (first !== 0x1f || second !== 0x8b) {
						if (member) return; // what follows a member and is none: ignored
						throw new ZlibError("incorrect header check");
					}
					if ((yield* r.bits(8)) !== 8) throw new ZlibError("unknown compression method");
					const flags = yield* r.bits(8);
					for (let i = 0; i < 6; i++) yield* r.bits(8);
					if (flags & 4) for (let n = yield* r.bits(16); n--; ) yield* r.bits(8);
					if (flags & 8) while (yield* r.bits(8));
					if (flags & 16) while (yield* r.bits(8));
					if (flags & 2) yield* r.bits(16);
				} else {
					if ((first * 256 + second) % 31 || (first & 15) !== 8) throw new ZlibError("incorrect header check");
					if (second & 32) {
						for (let i = 0; i < 4; i++) yield* r.bits(8);
						if (!dictionary) throw new ZlibError("Missing dictionary", 2, "Z_NEED_DICT");
						this.#preload(dictionary);
					}
				}
			}
			this.#sum = mode === INFLATERAW ? undefined : gzip ? crc32 : adler32;
			this.#check = gzip ? 0 : 1;
			this.#size = 0;
			this.#summed = this.w.dropped + this.w.len;
			const body = inflateBody(r, this.w);
			for (let step = body.next(); !step.done; step = body.next()) {
				this.#catchUp();
				yield;
			}
			this.#catchUp();
			if (mode === INFLATERAW) return;
			r.align();
			const trailer: number[] = [];
			for (let i = 0; i < (gzip ? 8 : 4); i++) trailer.push(yield* r.bits(8));
			const at = new DataView(Uint8Array.from(trailer).buffer);
			if (at.getUint32(0, gzip) !== this.#check) throw new ZlibError("incorrect data check");
			if (!gzip) return;
			if (at.getUint32(4, true) !== this.#size >>> 0) throw new ZlibError("incorrect length check");
			// gzip files may be several members one after the other.
			if (!r.more()) {
				this.ended = true;
				yield;
				this.ended = false;
			}
		}
	}
	write(input: Uint8Array, flush: number): void {
		// Called again for the rest of the output: nothing more is read.
		if (this.ended && !input.length) return;
		const r = this.r;
		if (r.at < r.input.length) {
			const joined = new Uint8Array(r.input.length - r.at + input.length);
			joined.set(r.input.subarray(r.at));
			joined.set(input, joined.length - input.length);
			r.input = joined;
		} else r.input = input.slice();
		r.at = 0;
		if (this.#run.next().done) {
			this.ended = true;
			r.input = new Uint8Array(0);
		}
		if (flush === Z_FINISH && !this.ended) throw new ZlibError("unexpected end of file", -5, "Z_BUF_ERROR");
	}
}

// -- deflate ---------------------------------------------------------------

/** The fixed codes, bit-reversed as they are written. */
const FIXED_CODES = (() => {
	const codes = new Uint16Array(288);
	const t = FIXED[0];
	for (let i = t.codes.length - 1; i >= 0; i--) {
		const e = t.codes[i]!;
		codes[e >> 4] = i & ((1 << (e & 15)) - 1);
	}
	return codes;
})();
const REVERSE5 = Uint8Array.from({ length: 30 }, (_, i) => ((i & 1) << 4) | ((i & 2) << 2) | (i & 4) | ((i & 8) >> 2) | ((i & 16) >> 4));
const LENGTH_CODE = new Uint8Array(259);
LENGTH_BASE.forEach((base, code) => {
	for (let n = base; n < base + (1 << LENGTH_EXTRA[code]!) && n <= 258; n++) LENGTH_CODE[n] = code;
});
LENGTH_CODE[258] = 28;
const distCode = (d: number): number => {
	if (d <= 4) return d - 1;
	const log = 31 - Math.clz32(d - 1);
	return 2 * log + (((d - 1) >> (log - 1)) & 1);
};

class Deflate {
	w = new Window();
	ended = false;
	level: number;
	#mode: number;
	#pending: Uint8Array[] = [];
	#length = 0;
	#history = new Uint8Array(0);
	#hold = 0;
	#count = 0;
	#check: number;
	#size = 0;
	#started = false;

	constructor(mode: number, level: number, dictionary?: Uint8Array) {
		this.#mode = mode;
		this.level = level;
		this.#check = mode === GZIP ? 0 : 1;
		if (dictionary) this.#history = dictionary.slice(Math.max(0, dictionary.length - 32768));
		this.#dictionary = dictionary ? adler32(dictionary) : undefined;
	}
	#dictionary: number | undefined;
	#byte(b: number): void {
		this.w.room(1);
		this.w.buf[this.w.len++] = b;
	}
	#bits(value: number, n: number): void {
		this.#hold |= value << this.#count;
		this.#count += n;
		while (this.#count >= 8) {
			this.#byte(this.#hold & 255);
			this.#hold >>>= 8;
			this.#count -= 8;
		}
	}
	#align(): void {
		if (this.#count) this.#bits(0, 8 - this.#count);
	}
	#header(): void {
		if (this.#started) return;
		this.#started = true;
		if (this.#mode === GZIP) [0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3].forEach((b) => this.#byte(b));
		else if (this.#mode === DEFLATE) {
			if (this.#dictionary === undefined) [0x78, 0x9c].forEach((b) => this.#byte(b));
			else {
				[0x78, 0xbb].forEach((b) => this.#byte(b));
				for (let s = 24; s >= 0; s -= 8) this.#byte((this.#dictionary >>> s) & 255);
			}
		}
	}
	#stored(data: Uint8Array, last: boolean): void {
		let at = 0;
		do {
			const n = Math.min(65535, data.length - at);
			this.#bits(last && at + n === data.length ? 1 : 0, 3);
			this.#align();
			[n & 255, n >> 8, ~n & 255, (~n >> 8) & 255].forEach((b) => this.#byte(b));
			this.w.room(n);
			this.w.buf.set(data.subarray(at, at + n), this.w.len);
			this.w.len += n;
			at += n;
		} while (at < data.length);
	}
	/** One fixed Huffman block, with matches found by chained hashes of three bytes. */
	#compress(data: Uint8Array, last: boolean): void {
		if (this.level === 0) return this.#stored(data, last);
		const all = new Uint8Array(this.#history.length + data.length);
		all.set(this.#history);
		all.set(data, this.#history.length);
		const head = new Int32Array(1 << 15).fill(-1), prev = new Int32Array(all.length);
		const insert = (i: number) => {
			if (i + 2 >= all.length) return -1;
			const h = ((all[i]! << 10) ^ (all[i + 1]! << 5) ^ all[i + 2]!) & 0x7fff;
			const found = head[h]!;
			prev[i] = found;
			head[h] = i;
			return found;
		};
		const depth = [4, 4, 8, 16, 32, 64, 128, 256, 512, 1024][this.level < 0 ? 6 : this.level]!;
		const literal = (s: number) => this.#bits(FIXED_CODES[s]!, FIXED_LITERALS[s]!);
		this.#bits(last ? 3 : 2, 3);
		let i = 0;
		while (i < this.#history.length) insert(i++);
		while (i < all.length) {
			let best = 0, distance = 0;
			const max = Math.min(258, all.length - i);
			for (let j = insert(i), tries = depth; j >= 0 && i - j <= 32768 && tries--; j = prev[j]!) {
				if (all[j + best] !== all[i + best]) continue;
				let n = 0;
				while (n < max && all[j + n] === all[i + n]) n++;
				if (n > best) {
					best = n;
					distance = i - j;
					if (n === max) break;
				}
			}
			if (best < 3) {
				literal(all[i++]!);
				continue;
			}
			const l = LENGTH_CODE[best]!, d = distCode(distance);
			literal(257 + l);
			this.#bits(best - LENGTH_BASE[l]!, LENGTH_EXTRA[l]!);
			this.#bits(REVERSE5[d]!, 5);
			this.#bits(distance - DIST_BASE[d]!, DIST_EXTRA[d]!);
			for (let k = 1; k < best; k++) insert(i + k);
			i += best;
		}
		literal(256);
		this.#history = all.slice(Math.max(0, all.length - 32768));
	}
	#take(): Uint8Array {
		const out = new Uint8Array(this.#length);
		let at = 0;
		for (const c of this.#pending) {
			out.set(c, at);
			at += c.length;
		}
		this.#pending = [];
		this.#length = 0;
		return out;
	}
	write(input: Uint8Array, flush: number): void {
		if (this.ended) return;
		if (input.length) {
			this.#check = this.#mode === GZIP ? crc32(input, this.#check) : adler32(input, this.#check);
			this.#size += input.length;
			this.#pending.push(input.slice());
			this.#length += input.length;
		}
		if (flush === Z_NO_FLUSH && this.#length < 65536) return;
		this.#header();
		if (flush === Z_FINISH) {
			this.#compress(this.#take(), true);
			this.#align();
			const word = (v: number, little: boolean) => [0, 8, 16, 24].forEach((s) => this.#byte((v >>> (little ? s : 24 - s)) & 255));
			if (this.#mode === GZIP) {
				word(this.#check, true);
				word(this.#size >>> 0, true);
			} else if (this.#mode === DEFLATE) word(this.#check, false);
			this.ended = true;
			return;
		}
		if (this.#length) this.#compress(this.#take(), false);
		if (flush !== Z_NO_FLUSH) {
			// An empty stored block ends on a byte boundary: all before it can be read.
			this.#stored(new Uint8Array(0), false);
			if (flush === Z_FULL_FLUSH) this.#history = new Uint8Array(0);
		}
	}
}

// -- the binding -------------------------------------------------------------

const view = (v: ArrayBufferView, at: number, n: number) => new Uint8Array(v.buffer as ArrayBuffer, v.byteOffset + at, n);

/** lib/zlib.js's handle: write() takes all its input; its output is read over as many calls as the buffers need. */
class Zlib {
	#mode: number;
	#level = -1;
	#dictionary?: Uint8Array;
	#state!: Uint32Array;
	#done!: Function;
	#stream!: Inflate | Deflate;
	#closed = false;
	declare onerror: (message: string, errno: number, code: string) => void;

	constructor(mode: number) {
		this.#mode = mode;
	}
	init(_windowBits: number, level: number, _memLevel: number, _strategy: number, state: Uint32Array, done: Function, dictionary?: ArrayBufferView): boolean {
		this.#level = level;
		this.#state = state;
		this.#done = done;
		this.#dictionary = dictionary && view(dictionary, 0, dictionary.byteLength).slice();
		this.reset();
		return true;
	}
	reset(): void {
		const m = this.#mode;
		this.#stream = m === INFLATE || m === GUNZIP || m === INFLATERAW || m === UNZIP ? new Inflate(m, this.#dictionary)
			: new Deflate(m === DEFLATERAW ? DEFLATERAW : m === GZIP ? GZIP : DEFLATE, this.#level, this.#dictionary);
	}
	params(level: number): void {
		this.#level = level;
		if (this.#stream instanceof Deflate) this.#stream.level = level;
	}
	writeSync(flush: number, input: ArrayBufferView | null, inOff: number, inLen: number, out: ArrayBufferView, outOff: number, outLen: number): void {
		try {
			this.#stream.write(input && inLen ? view(input, inOff, inLen) : new Uint8Array(0), flush);
		} catch (e) {
			if (!(e instanceof ZlibError)) throw e;
			this.onerror(e.message, e.errno, e.code);
			return;
		}
		this.#state[0] = outLen - this.#stream.w.take(view(out, outOff, outLen));
		this.#state[1] = 0;
	}
	write(...args: [number, ArrayBufferView | null, number, number, ArrayBufferView, number, number]): void {
		// Counted by the event loop, as libuv's thread pool work is.
		(globalThis as any).setImmediate(() => {
			if (this.#closed) return;
			let failed = false;
			const report = this.onerror;
			this.onerror = (...a) => {
				failed = true;
				report.apply(this, a);
			};
			this.writeSync(...args);
			this.onerror = report;
			if (!failed) this.#done.call(this);
		});
	}
	close(): void {
		this.#closed = true;
	}
	getAvailInBefore(): number {
		return 0;
	}
}

export const zlibBinding = () => ({
	Zlib,
	crc32: (data: string | ArrayBufferView, value = 0) => crc32(typeof data === "string" ? new TextEncoder().encode(data) : view(data, 0, data.byteLength), value),
});
