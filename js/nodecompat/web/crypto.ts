// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// node:crypto's createHash, createHmac and hash on hash.ts. A Hash is also a
// stream, as Node's; its data is kept until digest().

import { concat, DIGESTS, hmac } from "./hash.ts";

const fail = (code: string, message: string) => Object.assign(new Error(message), { code });

export function createHashes(Buffer: any, Transform: any, nextTick: (fn: Function, ...a: unknown[]) => void) {
	const digestOf = (algorithm: unknown) => {
		// "SHA-256", "RSA-SHA256" and "sha256" are one.
		const d = DIGESTS[String(algorithm).toLowerCase().replace(/^rsa-/, "").replace("-", "")];
		if (!d) throw fail("ERR_OSSL_EVP_UNSUPPORTED", `Digest method not supported: ${algorithm}`);
		return d;
	};
	const bytes = (data: any, encoding?: string): Uint8Array => {
		if (typeof data === "string") return Buffer.from(data, encoding ?? "utf8");
		if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength);
		if (data instanceof ArrayBuffer) return new Uint8Array(data);
		throw Object.assign(new TypeError('The "data" argument must be of type string or an instance of Buffer, TypedArray, or DataView.'), { code: "ERR_INVALID_ARG_TYPE" });
	};
	const out = (digest: Uint8Array, encoding?: string) => {
		const b = Buffer.from(digest);
		return encoding && encoding !== "buffer" ? b.toString(encoding) : b;
	};

	class Hasher extends Transform {
		#run: (data: Uint8Array) => Uint8Array;
		#chunks: Uint8Array[];
		#done = false;
		constructor(run: (data: Uint8Array) => Uint8Array, chunks: Uint8Array[] = [], options?: object) {
			super(options);
			this.#run = run;
			this.#chunks = chunks;
		}
		update(data: unknown, encoding?: string): this {
			if (this.#done) throw fail("ERR_CRYPTO_HASH_FINALIZED", "Digest already called");
			this.#chunks.push(bytes(data, encoding).slice());
			return this;
		}
		digest(encoding?: string): any {
			if (this.#done) throw fail("ERR_CRYPTO_HASH_FINALIZED", "Digest already called");
			this.#done = true;
			return out(this.#run(concat(this.#chunks)), encoding);
		}
		copy(): Hasher {
			if (this.#done) throw fail("ERR_CRYPTO_HASH_FINALIZED", "Digest already called");
			return new Hasher(this.#run, [...this.#chunks]);
		}
		_transform(chunk: unknown, encoding: string, done: () => void): void {
			this.update(chunk, encoding === "buffer" ? undefined : encoding);
			done();
		}
		_flush(done: () => void): void {
			this.push(this.digest());
			done();
		}
	}

	return {
		createHash: (algorithm: string, options?: object) => new Hasher(digestOf(algorithm).run, [], options),
		createHmac: (algorithm: string, key: any, options?: any) => {
			const d = digestOf(algorithm);
			const k = bytes(key, options?.encoding).slice();
			return new Hasher((data) => hmac(d, k, data), [], options);
		},
		hash: (algorithm: string, data: unknown, outputEncoding = "hex") => out(digestOf(algorithm).run(bytes(data)), outputEncoding),
		getHashes: () => Object.keys(DIGESTS),
		timingSafeEqual: (a: ArrayBufferView, b: ArrayBufferView) => {
			const x = bytes(a), y = bytes(b);
			if (x.length !== y.length) throw Object.assign(new RangeError("Input buffers must have the same byte length"), { code: "ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH" });
			let different = 0;
			for (let i = 0; i < x.length; i++) different |= x[i]! ^ y[i]!;
			return different === 0;
		},
		pbkdf2Sync: (password: any, salt: any, iterations: number, length: number, digest: string) => {
			const d = digestOf(digest), p = bytes(password), s = bytes(salt);
			const result = new Uint8Array(length);
			for (let block = 1, at = 0; at < length; block++) {
				let u = hmac(d, p, concat([s, new Uint8Array([block >>> 24, block >>> 16, block >>> 8, block])]));
				const t = u.slice();
				for (let i = 1; i < iterations; i++) {
					u = hmac(d, p, u);
					for (let j = 0; j < t.length; j++) t[j]! ^= u[j]!;
				}
				result.set(t.subarray(0, length - at), at);
				at += t.length;
			}
			return Buffer.from(result);
		},
		pbkdf2(password: any, salt: any, iterations: number, length: number, digest: string, done: Function) {
			nextTick(() => {
				let key;
				try {
					key = this.pbkdf2Sync(password, salt, iterations, length, digest);
				} catch (e) {
					return done(e);
				}
				done(null, key);
			});
		},
	};
}
