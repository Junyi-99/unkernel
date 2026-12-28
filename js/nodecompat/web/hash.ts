// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The digests node:crypto computes synchronously, which WebCrypto cannot:
// MD5, SHA-1 and SHA-2. The round constants are computed from what defines
// them (roots of the first primes, sines), not listed.

const PRIMES: bigint[] = [];
for (let n = 2n; PRIMES.length < 80; n++) if (PRIMES.every((p) => n % p)) PRIMES.push(n);

function root(n: bigint, degree: bigint): bigint {
	let x = 1n << (BigInt(n.toString(2).length) / degree + 1n);
	for (;;) {
		const next = ((degree - 1n) * x + n / x ** (degree - 1n)) / degree;
		if (next >= x) return x;
		x = next;
	}
}
/** The first 64 bits of the fraction of a root, as [high, low]. */
const fraction = (p: bigint, degree: bigint): [number, number] => {
	const f = root(p << (64n * degree), degree) & 0xffffffffffffffffn;
	return [Number(f >> 32n) | 0, Number(f & 0xffffffffn) | 0];
};
const K512 = PRIMES.map((p) => fraction(p, 3n));
const H512 = PRIMES.slice(0, 8).map((p) => fraction(p, 2n));
const H384 = PRIMES.slice(8, 16).map((p) => fraction(p, 2n));
const K256 = Int32Array.from(K512.slice(0, 64), (k) => k[0]);
const MD5K = Int32Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) | 0);

/** The message with its padding: a 1 bit, zeros, and its length in bits. */
function pad(data: Uint8Array, block: number, lengthBytes: number, little: boolean): DataView {
	const total = Math.ceil((data.length + 1 + lengthBytes) / block) * block;
	const out = new Uint8Array(total);
	out.set(data);
	out[data.length] = 0x80;
	const view = new DataView(out.buffer);
	const bits = BigInt(data.length) * 8n;
	if (little) view.setBigUint64(total - 8, bits, true);
	else view.setBigUint64(total - 8, bits, false);
	return view;
}

const rol = (x: number, n: number) => (x << n) | (x >>> (32 - n));
const ror = (x: number, n: number) => (x >>> n) | (x << (32 - n));

function words(state: Int32Array | number[], bytes: number, little = false): Uint8Array {
	const out = new Uint8Array(bytes);
	const view = new DataView(out.buffer);
	for (let i = 0; i < bytes / 4; i++) view.setInt32(i * 4, state[i]!, little);
	return out;
}

function md5(data: Uint8Array): Uint8Array {
	const m = pad(data, 64, 8, true);
	const h = [0x67452301, 0xefcdab89 | 0, 0x98badcfe | 0, 0x10325476];
	const S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
	for (let at = 0; at < m.byteLength; at += 64) {
		let [a, b, c, d] = h as [number, number, number, number];
		for (let i = 0; i < 64; i++) {
			const r = i >> 4;
			const f = r === 0 ? (b & c) | (~b & d) : r === 1 ? (d & b) | (~d & c) : r === 2 ? b ^ c ^ d : c ^ (b | ~d);
			const g = r === 0 ? i : r === 1 ? (5 * i + 1) % 16 : r === 2 ? (3 * i + 5) % 16 : (7 * i) % 16;
			const t = d;
			d = c;
			c = b;
			b = (b + rol((a + f + MD5K[i]! + m.getInt32(at + g * 4, true)) | 0, S[r * 4 + (i % 4)]!)) | 0;
			a = t;
		}
		h[0] = (h[0]! + a) | 0;
		h[1] = (h[1]! + b) | 0;
		h[2] = (h[2]! + c) | 0;
		h[3] = (h[3]! + d) | 0;
	}
	return words(h, 16, true);
}

function sha1(data: Uint8Array): Uint8Array {
	const m = pad(data, 64, 8, false);
	const h = [0x67452301, 0xefcdab89 | 0, 0x98badcfe | 0, 0x10325476, 0xc3d2e1f0 | 0];
	const w = new Int32Array(80);
	for (let at = 0; at < m.byteLength; at += 64) {
		for (let i = 0; i < 80; i++) w[i] = i < 16 ? m.getInt32(at + i * 4) : rol(w[i - 3]! ^ w[i - 8]! ^ w[i - 14]! ^ w[i - 16]!, 1);
		let [a, b, c, d, e] = h as [number, number, number, number, number];
		for (let i = 0; i < 80; i++) {
			const f = i < 20 ? (b & c) | (~b & d) : i < 40 ? b ^ c ^ d : i < 60 ? (b & c) | (b & d) | (c & d) : b ^ c ^ d;
			const k = i < 20 ? 0x5a827999 : i < 40 ? 0x6ed9eba1 : i < 60 ? 0x8f1bbcdc : 0xca62c1d6;
			const t = (rol(a, 5) + f + e + k + w[i]!) | 0;
			e = d;
			d = c;
			c = rol(b, 30);
			b = a;
			a = t;
		}
		[a, b, c, d, e].forEach((v, i) => (h[i] = (h[i]! + v) | 0));
	}
	return words(h, 20);
}

function sha256(data: Uint8Array, init: number[], bytes: number): Uint8Array {
	const m = pad(data, 64, 8, false);
	const h = Int32Array.from(init);
	const w = new Int32Array(64);
	for (let at = 0; at < m.byteLength; at += 64) {
		for (let i = 0; i < 16; i++) w[i] = m.getInt32(at + i * 4);
		for (let i = 16; i < 64; i++) {
			const x = w[i - 15]!, y = w[i - 2]!;
			w[i] = (w[i - 16]! + (ror(x, 7) ^ ror(x, 18) ^ (x >>> 3)) + w[i - 7]! + (ror(y, 17) ^ ror(y, 19) ^ (y >>> 10))) | 0;
		}
		let a = h[0]!, b = h[1]!, c = h[2]!, d = h[3]!, e = h[4]!, f = h[5]!, g = h[6]!, k = h[7]!;
		for (let i = 0; i < 64; i++) {
			const t1 = (k + (ror(e, 6) ^ ror(e, 11) ^ ror(e, 25)) + ((e & f) ^ (~e & g)) + K256[i]! + w[i]!) | 0;
			const t2 = ((ror(a, 2) ^ ror(a, 13) ^ ror(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
			k = g;
			g = f;
			f = e;
			e = (d + t1) | 0;
			d = c;
			c = b;
			b = a;
			a = (t1 + t2) | 0;
		}
		h[0] = h[0]! + a;
		h[1] = h[1]! + b;
		h[2] = h[2]! + c;
		h[3] = h[3]! + d;
		h[4] = h[4]! + e;
		h[5] = h[5]! + f;
		h[6] = h[6]! + g;
		h[7] = h[7]! + k;
	}
	return words(h, bytes);
}

/** K512 in one array, for sha512's loop. */
const K512W = Int32Array.from(K512.flat());

/**
 * SHA-512 on pairs of 32-bit halves: [high, low] at even and odd indexes.
 * Its state is in local variables and its carries are taken once per sum:
 * npm checks every package with it, some 10 MB in a small project's install.
 */
function sha512(data: Uint8Array, init: [number, number][], bytes: number): Uint8Array {
	const m = pad(data, 128, 16, false);
	const h = Int32Array.from(init.flat());
	const w = new Int32Array(160);
	// A sum of low halves, as unsigned numbers, stays exact; what is above 32 bits is the carry.
	const TWO32 = 0x100000000;
	for (let at = 0; at < m.byteLength; at += 128) {
		for (let i = 0; i < 32; i++) w[i] = m.getInt32(at + i * 4);
		for (let i = 32; i < 160; i += 2) {
			const xh = w[i - 30]!, xl = w[i - 29]!, yh = w[i - 4]!, yl = w[i - 3]!;
			// s0: rotations by 1 and 8, a shift by 7. s1: rotations by 19 and 61, a shift by 6.
			const lo = (((xl >>> 1) | (xh << 31)) ^ ((xl >>> 8) | (xh << 24)) ^ ((xl >>> 7) | (xh << 25))) >>> 0;
			const lo1 = (((yl >>> 19) | (yh << 13)) ^ ((yh >>> 29) | (yl << 3)) ^ ((yl >>> 6) | (yh << 26))) >>> 0;
			const sum = lo + lo1 + (w[i - 31]! >>> 0) + (w[i - 13]! >>> 0);
			w[i] = (((xh >>> 1) | (xl << 31)) ^ ((xh >>> 8) | (xl << 24)) ^ (xh >>> 7))
				+ (((yh >>> 19) | (yl << 13)) ^ ((yl >>> 29) | (yh << 3)) ^ (yh >>> 6))
				+ w[i - 32]! + w[i - 14]! + ((sum / TWO32) | 0);
			w[i + 1] = sum | 0;
		}
		let ah = h[0]!, al = h[1]!, bh = h[2]!, bl = h[3]!, ch = h[4]!, cl = h[5]!, dh = h[6]!, dl = h[7]!;
		let eh = h[8]!, el = h[9]!, fh = h[10]!, fl = h[11]!, gh = h[12]!, gl = h[13]!, kh = h[14]!, kl = h[15]!;
		for (let i = 0; i < 160; i += 2) {
			// S1: rotations by 14, 18 and 41. S0: by 28, 34 and 39.
			const t1 = (kl >>> 0) + ((((el >>> 14) | (eh << 18)) ^ ((el >>> 18) | (eh << 14)) ^ ((eh >>> 9) | (el << 23))) >>> 0)
				+ (((el & fl) ^ (~el & gl)) >>> 0) + (K512W[i + 1]! >>> 0) + (w[i + 1]! >>> 0);
			const t1h = (kh + (((eh >>> 14) | (el << 18)) ^ ((eh >>> 18) | (el << 14)) ^ ((el >>> 9) | (eh << 23)))
				+ ((eh & fh) ^ (~eh & gh)) + K512W[i]! + w[i]! + ((t1 / TWO32) | 0)) | 0;
			const t1l = t1 | 0;
			const t2 = ((((al >>> 28) | (ah << 4)) ^ ((ah >>> 2) | (al << 30)) ^ ((ah >>> 7) | (al << 25))) >>> 0)
				+ (((al & bl) ^ (al & cl) ^ (bl & cl)) >>> 0);
			const t2h = ((((ah >>> 28) | (al << 4)) ^ ((al >>> 2) | (ah << 30)) ^ ((al >>> 7) | (ah << 25)))
				+ ((ah & bh) ^ (ah & ch) ^ (bh & ch)) + ((t2 / TWO32) | 0)) | 0;
			kh = gh;
			kl = gl;
			gh = fh;
			gl = fl;
			fh = eh;
			fl = el;
			const e = (dl >>> 0) + (t1l >>> 0);
			eh = (dh + t1h + ((e / TWO32) | 0)) | 0;
			el = e | 0;
			dh = ch;
			dl = cl;
			ch = bh;
			cl = bl;
			bh = ah;
			bl = al;
			const a = (t1l >>> 0) + (t2 >>> 0);
			ah = (t1h + t2h + ((a / TWO32) | 0)) | 0;
			al = a | 0;
		}
		add64(h, 0, ah, al);
		add64(h, 2, bh, bl);
		add64(h, 4, ch, cl);
		add64(h, 6, dh, dl);
		add64(h, 8, eh, el);
		add64(h, 10, fh, fl);
		add64(h, 12, gh, gl);
		add64(h, 14, kh, kl);
	}
	return words(h, bytes);
}
/** h[i]:h[i + 1] += x:y */
function add64(h: Int32Array, i: number, x: number, y: number): void {
	const sum = (h[i + 1]! >>> 0) + (y >>> 0);
	h[i] = h[i]! + x + (sum > 0xffffffff ? 1 : 0);
	h[i + 1] = sum;
}

export interface Digest {
	/** Bytes of a block, which HMAC pads its key to. */
	block: number;
	run(data: Uint8Array): Uint8Array;
}

export const DIGESTS: Record<string, Digest> = {
	md5: { block: 64, run: md5 },
	sha1: { block: 64, run: sha1 },
	sha224: { block: 64, run: (d) => sha256(d, H384.map((h) => h[1]), 28) },
	sha256: { block: 64, run: (d) => sha256(d, H512.map((h) => h[0]), 32) },
	sha384: { block: 128, run: (d) => sha512(d, H384, 48) },
	sha512: { block: 128, run: (d) => sha512(d, H512, 64) },
};

export function concat(chunks: Uint8Array[]): Uint8Array {
	if (chunks.length === 1) return chunks[0]!;
	const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
	let at = 0;
	for (const c of chunks) {
		out.set(c, at);
		at += c.length;
	}
	return out;
}

export function hmac(d: Digest, key: Uint8Array, data: Uint8Array): Uint8Array {
	const k = new Uint8Array(d.block);
	k.set(key.length > d.block ? d.run(key) : key);
	const inner = d.run(concat([k.map((b) => b ^ 0x36), data]));
	return d.run(concat([k.map((b) => b ^ 0x5c), inner]));
}
