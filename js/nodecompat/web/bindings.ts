// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// What Node's lib/ gets from C++ (internalBinding), written in JavaScript:
// enough of it for the modules that do not reach an operating system
// (buffer, util, events, stream, path, url, querystring, string_decoder,
// assert). What the engine does not let JavaScript see (a promise's state,
// a proxy's target) is answered with "unknown", which only util.inspect
// shows. No Node or DOM APIs: lib.ts loads this where there are none.

import { promiseDetails } from "./modulewrap.ts";
import { callSites, proxyDetails } from "./engine.ts";
import { wasmWebApi } from "./globals.ts";
import { bytesOf as plainBytes, icuBinding, invalidData } from "./icu.ts";
import { uvBinding } from "../svc.ts";
import { privateSymbol } from "./private.ts";
import { ipcSerdes, serdesBinding } from "./serdes.ts";
import { zlibBinding } from "./zlib.ts";

const tag = (v: unknown): string => Object.prototype.toString.call(v).slice(8, -1);
const isObj = (v: unknown): v is object => v !== null && (typeof v === "object" || typeof v === "function");
/** Whether `fn` accepts v as its receiver: tells an object's internal slots, whatever its prototype says. */
const brand = (fn: Function) => (v: unknown): boolean => {
	if (!isObj(v)) return false;
	try {
		fn.call(v);
		return true;
	} catch {
		return false;
	}
};
const getter = (proto: object, name: string | symbol): Function => Object.getOwnPropertyDescriptor(proto, name)!.get!;

const typedName = getter(Object.getPrototypeOf(Uint8Array.prototype), Symbol.toStringTag);
const typed = (v: unknown): string | undefined => (isObj(v) ? (typedName.call(v) as string | undefined) : undefined);

function types(): Record<string, (v: unknown) => boolean> {
	// Buffer.from() asks this of every view it is given: a view is neither, and `brand` would throw and catch to tell.
	const buffer = (ok: (v: unknown) => boolean) => (v: unknown) => !ArrayBuffer.isView(v) && ok(v);
	const isArrayBuffer = buffer(brand(getter(ArrayBuffer.prototype, "byteLength")));
	const isShared = typeof SharedArrayBuffer === "function" ? buffer(brand(getter(SharedArrayBuffer.prototype, "byteLength"))) : () => false;
	const boxed = (name: string, proto: { valueOf(): unknown }) => {
		const ok = brand(proto.valueOf);
		return (v: unknown) => typeof v === "object" && tag(v) === name && ok(v);
	};
	const byTag = (...names: string[]) => (v: unknown) => isObj(v) && names.includes(tag(v));
	const t: Record<string, (v: unknown) => boolean> = {
		isArrayBuffer,
		isSharedArrayBuffer: isShared,
		isAnyArrayBuffer: (v) => isArrayBuffer(v) || isShared(v),
		isDate: brand(Date.prototype.getTime),
		isRegExp: brand(getter(RegExp.prototype, "flags")) && ((v) => tag(v) === "RegExp"),
		isMap: brand(getter(Map.prototype, "size")),
		isSet: brand(getter(Set.prototype, "size")),
		isWeakMap: (v) => isObj(v) && tag(v) === "WeakMap",
		isWeakSet: (v) => isObj(v) && tag(v) === "WeakSet",
		isPromise: (v) => v instanceof Promise || (isObj(v) && tag(v) === "Promise"),
		isNativeError: (Error as any).isError ?? ((v) => v instanceof Error || (isObj(v) && tag(v) === "Error")),
		isDataView: brand(getter(DataView.prototype, "byteLength")),
		isNumberObject: boxed("Number", Number.prototype),
		isStringObject: boxed("String", String.prototype),
		isBooleanObject: boxed("Boolean", Boolean.prototype),
		isBigIntObject: boxed("BigInt", BigInt.prototype),
		isSymbolObject: boxed("Symbol", Symbol.prototype),
		isAsyncFunction: byTag("AsyncFunction", "AsyncGeneratorFunction"),
		isGeneratorFunction: byTag("GeneratorFunction", "AsyncGeneratorFunction"),
		isGeneratorObject: byTag("Generator", "AsyncGenerator"),
		isMapIterator: byTag("Map Iterator"),
		isSetIterator: byTag("Set Iterator"),
		isArgumentsObject: byTag("Arguments"),
		isModuleNamespaceObject: byTag("Module"),
		isExternal: () => false,
		isProxy: (v) => v !== null && (typeof v === "object" || typeof v === "function") && proxyDetails(v as object) !== undefined,
		isCryptoKey: byTag("CryptoKey"),
		isKeyObject: () => false,
	};
	t.isBoxedPrimitive = (v) => t.isNumberObject!(v) || t.isStringObject!(v) || t.isBooleanObject!(v) || t.isBigIntObject!(v) || t.isSymbolObject!(v);
	// util.types' and internal/util/types' typed array tests.
	t.isArrayBufferView = (v) => ArrayBuffer.isView(v);
	t.isTypedArray = (v) => typed(v) !== undefined;
	for (const n of ["Uint8Array", "Uint8ClampedArray", "Uint16Array", "Uint32Array", "Int8Array", "Int16Array", "Int32Array", "Float16Array", "Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array"])
		t[`is${n}`] = (v) => typed(v) === n;
	return t;
}

/** A host name as the platform's URL writes it (IDNA, lower case); "" for none. */
export function domainToASCII(s: string): string {
	try {
		return s === "" ? "" : new URL(`ws://${s}`).hostname;
	} catch {
		return "";
	}
}

// -- buffer -------------------------------------------------------------------

/** The order of internalBinding('string_decoder').encodings: how fill() and indexOf() name one. */
const ENCODINGS = ["ascii", "utf8", "base64", "utf16le", "latin1", "hex", "buffer", "base64url"];
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const B64VAL = new Int8Array(128).fill(-1);
for (let i = 0; i < 64; i++) B64VAL[B64.charCodeAt(i)] = B64VAL[B64URL.charCodeAt(i)] = i;
const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));

const u8 = (v: ArrayBufferView | ArrayBufferLike): Uint8Array =>
	ArrayBuffer.isView(v) ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : new Uint8Array(v);

const utf8Decoder = new TextDecoder("utf-8", { ignoreBOM: true });
const utf8Encoder = new TextEncoder();

function fromCodes(codes: ArrayLike<number>): string {
	let s = "";
	for (let i = 0; i < codes.length; i += 8192) s += String.fromCharCode.apply(null, Array.prototype.slice.call(codes, i, i + 8192) as number[]);
	return s;
}
const decode: Record<string, (b: Uint8Array) => string> = {
	// A view of shared memory is copied: TextDecoder refuses one.
	utf8: (b) => utf8Decoder.decode(b.buffer instanceof ArrayBuffer ? b : b.slice()),
	latin1: (b) => fromCodes(b),
	ascii: (b) => fromCodes(b.map((c) => c & 0x7f)),
	utf16le: (b) => {
		const codes = new Uint16Array(b.length >> 1);
		for (let i = 0; i < codes.length; i++) codes[i] = b[2 * i]! | (b[2 * i + 1]! << 8);
		return fromCodes(codes);
	},
	hex: (b) => {
		let s = "";
		for (let i = 0; i < b.length; i++) s += HEX[b[i]!];
		return s;
	},
	base64: (b) => encode64(b, B64, true),
	base64url: (b) => encode64(b, B64URL, false),
};
function encode64(b: Uint8Array, abc: string, pad: boolean): string {
	let s = "";
	let i = 0;
	for (; i + 2 < b.length; i += 3) {
		const n = (b[i]! << 16) | (b[i + 1]! << 8) | b[i + 2]!;
		s += abc[n >> 18]! + abc[(n >> 12) & 63]! + abc[(n >> 6) & 63]! + abc[n & 63]!;
	}
	const left = b.length - i;
	if (left) {
		const n = (b[i]! << 16) | (left === 2 ? b[i + 1]! << 8 : 0);
		s += abc[n >> 18]! + abc[(n >> 12) & 63]! + (left === 2 ? abc[(n >> 6) & 63]! : "");
		if (pad) s += left === 2 ? "=" : "==";
	}
	return s;
}
/** The bytes of a whole string. */
const bytesOf: Record<string, (s: string) => Uint8Array> = {
	utf8: (s) => utf8Encoder.encode(s),
	latin1: (s) => {
		const out = new Uint8Array(s.length);
		for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
		return out;
	},
	ascii: (s) => bytesOf.latin1!(s),
	utf16le: (s) => {
		const out = new Uint8Array(s.length * 2);
		for (let i = 0; i < s.length; i++) {
			const c = s.charCodeAt(i);
			out[2 * i] = c & 0xff;
			out[2 * i + 1] = c >> 8;
		}
		return out;
	},
	// Up to the first pair that is not hex.
	hex: (s) => {
		const out = new Uint8Array(s.length >> 1);
		let n = 0;
		for (; n < out.length; n++) {
			const pair = s.slice(2 * n, 2 * n + 2);
			if (!/^[0-9a-fA-F]{2}$/.test(pair)) break;
			out[n] = parseInt(pair, 16);
		}
		return out.subarray(0, n);
	},
	// Lenient as Node's: other characters are skipped, "=" ends it, both alphabets.
	base64: (s) => {
		const out = new Uint8Array((s.length * 3) >> 2);
		let n = 0, acc = 0, bits = 0;
		for (let i = 0; i < s.length; i++) {
			// As Node: of a wider character, its low byte.
			const c = s.charCodeAt(i) & 0xff;
			if (c === 61) break;
			const v = c < 128 ? B64VAL[c]! : -1;
			if (v < 0) continue;
			acc = ((acc << 6) | v) & 0xffffff;
			bits += 6;
			if (bits >= 8) {
				bits -= 8;
				out[n++] = (acc >> bits) & 0xff;
			}
		}
		return out.subarray(0, n);
	},
	base64url: (s) => bytesOf.base64!(s),
};

const slice = (enc: string) => (buf: Uint8Array, start = 0, end = buf.length): string => {
	const s = Math.max(0, Math.trunc(start) || 0);
	const e = Math.min(buf.length, Math.max(s, Math.trunc(end)));
	return decode[enc]!(u8(buf).subarray(s, e));
};
/** (buf, string, offset, length) -> bytes written. */
const write = (enc: string) => (buf: Uint8Array, string: string, offset = 0, length = buf.length - offset): number => {
	const room = u8(buf).subarray(offset, offset + Math.max(0, Math.min(length, buf.length - offset)));
	if (enc === "utf8") {
		if (room.buffer instanceof ArrayBuffer) return utf8Encoder.encodeInto(string, room).written;
		const copy = new Uint8Array(room.length);
		const n = utf8Encoder.encodeInto(string, copy).written;
		room.set(copy.subarray(0, n));
		return n;
	}
	const data = bytesOf[enc]!(string);
	let n = Math.min(data.length, room.length);
	if (enc === "utf16le") n &= ~1;
	room.set(data.subarray(0, n));
	return n;
};

function compare(a: Uint8Array, b: Uint8Array): number {
	const n = Math.min(a.length, b.length);
	for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i]! < b[i]! ? -1 : 1;
	return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
}

/** Node's search: `dir` true forwards; matches start at or after (before) byteOffset and end by `end`. */
function search(hay: Uint8Array, needle: Uint8Array, byteOffset: number, dir: boolean, end: number, step: number): number {
	const len = hay.length;
	end = end === undefined ? len : Math.min(end < 0 ? Math.max(len + end, 0) : end, len);
	let at = byteOffset < 0 ? byteOffset + len : byteOffset;
	const m = needle.length;
	if (at < 0) {
		if (!dir) return -1;
		at = 0;
	}
	if (m === 0) return Math.min(at, end);
	const last = end - m;
	if (!dir) at = Math.min(at, last);
	for (let i = at; dir ? i <= last : i >= 0; i += dir ? step : -step) {
		let j = 0;
		while (j < m && hay[i + j] === needle[j]) j++;
		if (j === m) return i;
	}
	return -1;
}

function buffer() {
	const swap = (size: number) => (buf: Uint8Array) => {
		for (let i = 0; i + size <= buf.length; i += size) buf.subarray(i, i + size).reverse();
	};
	return {
		kMaxLength: Number.MAX_SAFE_INTEGER,
		kStringMaxLength: 2 ** 29 - 24,
		asciiSlice: slice("ascii"), latin1Slice: slice("latin1"), utf8Slice: slice("utf8"), ucs2Slice: slice("utf16le"),
		hexSlice: slice("hex"), base64Slice: slice("base64"), base64urlSlice: slice("base64url"),
		asciiWriteStatic: write("ascii"), latin1WriteStatic: write("latin1"), utf8WriteStatic: write("utf8"),
		ucs2Write: write("utf16le"), hexWrite: write("hex"), base64Write: write("base64"), base64urlWrite: write("base64url"),
		byteLengthUtf8: (s: string) => {
			let n = 0;
			for (let i = 0; i < s.length; i++) {
				const c = s.charCodeAt(i);
				if (c < 0x80) n += 1;
				else if (c < 0x800) n += 2;
				else if (c >= 0xd800 && c < 0xdc00 && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
					n += 4;
					i++;
				} else n += 3;
			}
			return n;
		},
		stringLengthUtf8: (b: ArrayBufferView) => decode.utf8!(u8(b)).length,
		compare,
		compareOffset: (source: Uint8Array, target: Uint8Array, targetStart = 0, sourceStart = 0, targetEnd = target.length, sourceEnd = source.length) =>
			compare(source.subarray(sourceStart, Math.max(sourceStart, sourceEnd)), target.subarray(targetStart, Math.max(targetStart, targetEnd))),
		copy: (source: ArrayBufferView, target: ArrayBufferView, targetStart: number, sourceStart: number, n: number) => {
			u8(target).set(u8(source).subarray(sourceStart, sourceStart + n), targetStart);
			return n;
		},
		fill: (buf: Uint8Array, value: unknown, offset: number, end: number, encoding?: string) => {
			if (offset < 0 || end < 0) throw Object.assign(new RangeError(`The value of "${offset < 0 ? "start" : "end"}" is out of range.`), { code: "ERR_OUT_OF_RANGE" });
			if (offset > end || end > buf.length) return -2;
			let data: Uint8Array;
			if (typeof value === "string") data = bytesOf[normalize(encoding)]!(value);
			else if (ArrayBuffer.isView(value)) data = u8(value);
			else data = Uint8Array.of(Number(value) & 255);
			if (offset === end) return 0;
			if (!data.length) return -1;
			for (let i = offset; i < end; i += data.length) buf.set(data.subarray(0, Math.min(data.length, end - i)), i);
			return 0;
		},
		indexOfString: (buf: Uint8Array, value: string, byteOffset: number, encoding: number, dir: boolean, end: number) => {
			const enc = ENCODINGS[encoding]!;
			return search(u8(buf), bytesOf[enc]!(value), byteOffset, dir, end, enc === "utf16le" ? 2 : 1);
		},
		indexOfBuffer: (buf: ArrayBufferView, value: ArrayBufferView, byteOffset: number, encoding: number, dir: boolean, end: number) =>
			search(u8(buf), u8(value), byteOffset, dir, end, ENCODINGS[encoding] === "utf16le" ? 2 : 1),
		indexOfNumber: (buf: ArrayBufferView, value: number, byteOffset: number, dir: boolean, end: number) =>
			search(u8(buf), Uint8Array.of(value & 255), byteOffset, dir, end, 1),
		swap16: swap(2), swap32: swap(4), swap64: swap(8),
		isAscii: (v: ArrayBufferView) => u8(v).every((c) => c < 128),
		isUtf8: (v: ArrayBufferView) => {
			try {
				new TextDecoder("utf-8", { fatal: true }).decode(u8(v).slice());
				return true;
			} catch {
				return false;
			}
		},
		atob: (s: string) => {
			try {
				return atob(s);
			} catch {
				return /^[A-Za-z0-9+/=\s]*$/.test(s) ? -1 : -2;
			}
		},
		btoa: (s: string) => {
			try {
				return btoa(s);
			} catch {
				return -1;
			}
		},
		createUnsafeArrayBuffer: (n: number) => new ArrayBuffer(n),
		setDetachKey: () => {},
		getZeroFillToggle: () => undefined,
		setBufferPrototype: () => {},
		copyArrayBuffer: (dst: ArrayBuffer, dstStart: number, src: ArrayBuffer, srcStart: number, n: number) => new Uint8Array(dst).set(new Uint8Array(src, srcStart, n), dstStart),
	};
}
const normalize = (e?: string): string => {
	const n = String(e ?? "utf8").toLowerCase();
	return n === "ucs2" || n === "ucs-2" || n === "utf-16le" ? "utf16le" : n === "utf-8" ? "utf8" : n === "binary" ? "latin1" : n;
};

// -- string_decoder -----------------------------------------------------------

/** lib/string_decoder.js keeps its state in a buffer; the decoder here keeps it beside it. */
function stringDecoder() {
	const state = new WeakMap<Uint8Array, { dec?: TextDecoder; left: number[]; enc: string }>();
	const SIZE = 7, kIncompleteCharactersStart = 0, kIncompleteCharactersEnd = 4, kMissingBytes = 4, kBufferedBytes = 5, kEncodingField = 6;
	const of = (s: Uint8Array) => {
		let st = state.get(s);
		if (!st) state.set(s, (st = { left: [], enc: ENCODINGS[s[kEncodingField]!]! }));
		return st;
	};
	/** How many bytes at the end of b begin a character that is not complete, and how many it lacks. */
	const tail = (enc: string, b: Uint8Array): [number, number] => {
		const n = b.length;
		if (enc === "utf8") {
			for (let back = 1; back <= Math.min(3, n); back++) {
				const c = b[n - back]!;
				if ((c & 0xc0) === 0x80) continue;
				const need = c >= 0xf0 && c < 0xf8 ? 4 : c >= 0xe0 ? 3 : c >= 0xc0 ? 2 : 1;
				return need > back ? [back, need - back] : [0, 0];
			}
			return [0, 0];
		}
		if (enc === "utf16le") {
			if (n % 2) return [1, 1];
			const hi = n >= 2 && (b[n - 1]! & 0xfc) === 0xd8;
			return hi ? [2, 2] : [0, 0];
		}
		if (enc === "base64" || enc === "base64url") return n % 3 ? [n % 3, 3 - (n % 3)] : [0, 0];
		return [0, 0];
	};
	const run = (s: Uint8Array, chunk: Uint8Array, last: boolean): string => {
		const st = of(s);
		const all = new Uint8Array(st.left.length + chunk.length);
		all.set(st.left);
		all.set(chunk, st.left.length);
		const [keep, lack] = last ? [0, 0] : tail(st.enc, all);
		st.left = Array.from(all.subarray(all.length - keep));
		s.set(st.left.slice(0, 4), kIncompleteCharactersStart);
		s[kMissingBytes] = lack;
		s[kBufferedBytes] = st.left.length;
		return decode[st.enc]!(all.subarray(0, all.length - keep));
	};
	return {
		encodings: ENCODINGS,
		kIncompleteCharactersStart, kIncompleteCharactersEnd, kMissingBytes, kBufferedBytes, kEncodingField, kNumFields: 7, kSize: SIZE,
		decode: (s: Uint8Array, chunk: ArrayBufferView) => run(s, u8(chunk), false),
		flush: (s: Uint8Array) => {
			const st = of(s);
			// A split utf16 unit is dropped; a started utf8 character becomes U+FFFD.
			if (st.enc === "utf16le" && st.left.length % 2) st.left.pop();
			return run(s, new Uint8Array(0), true);
		},
	};
}

// -- util and the rest ---------------------------------------------------------

/** Symbols by name, made when first asked for: the private ones, and internalBinding('symbols'). */
const symbolTable = (make: (name: string) => symbol = Symbol): Record<string, symbol> =>
	new Proxy({} as Record<string, symbol>, { get: (t, k) => (typeof k === "string" ? (t[k] ??= make(k)) : undefined), has: () => true });

function util(isTypes: Record<string, (v: unknown) => boolean>, requireLib: (id: string) => any) {
	const privates = symbolTable(privateSymbol);
	const isIndex = (k: string) => /^(?:0|[1-9]\d*)$/.test(k) && Number(k) < 2 ** 32 - 1;
	return {
		privateSymbols: privates,
		shouldAbortOnUncaughtToggle: [0],
		getOwnNonIndexProperties: (o: object, filter: number) => {
			const keys = (Reflect.ownKeys(o) as (string | symbol)[]).filter((k) => (typeof k === "symbol" ? !(filter & 16) : !isIndex(k)));
			return filter & 2 ? keys.filter((k) => Object.prototype.propertyIsEnumerable.call(o, k)) : keys;
		},
		getConstructorName: (o: object) => {
			for (let p: any = o; p; p = Object.getPrototypeOf(p)) {
				const c = Object.getOwnPropertyDescriptor(p, "constructor")?.value;
				if (typeof c === "function" && c.name) return c.name;
			}
			return tag(o);
		},
		getPromiseDetails: (p: object) => promiseDetails(p) ?? [0, undefined],
		getProxyDetails: (v: object, both = true) => (both ? proxyDetails(v) : proxyDetails(v)?.[0]),
		getExternalValue: () => 0,
		// util.inspect's look inside a collection or an iterator, without consuming it where it cannot be copied.
		previewEntries: (o: any, isIterator?: boolean) => {
			if (isTypes.isMap!(o)) return [[...o].flat(), true];
			if (isTypes.isSet!(o)) return isIterator === undefined ? [...o] : [[...o], false];
			return isIterator === undefined ? [] : [[], false];
		},
		// (Without the function of lib that asks.)
		getCallSites: (n: number) => callSites(n + 1).slice(1),
		getCallerLocation() {
			const s = callSites(2)[1];
			return s && [s.lineNumber, s.columnNumber, s.scriptName];
		},
		isInsideNodeModules: (n = 10) => /[\\/]node_modules[\\/]/.test(callSites(n).find((s) => !s.scriptName.startsWith("node:"))?.scriptName ?? ""),
		defineLazyProperties: (target: object, id: string, keys: string[], enumerable = true) => {
			for (const key of keys) {
				let value: unknown, done = false;
				Object.defineProperty(target, key, {
					enumerable, configurable: true,
					get: () => (done ? value : ((done = true), (value = requireLib(id)[key]))),
					set: (v) => {
						done = true;
						value = v;
					},
				});
			}
		},
		constructSharedArrayBuffer: (n: number) => new SharedArrayBuffer(n),
		guessHandleType: () => "UNKNOWN",
		toUSVString: (s: string) => (s as any).toWellFormed(),
		sleep: (ms: number) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
		arrayBufferViewHasBuffer: () => true,
		parseEnv: () => ({}),
		styleText: undefined,
	};
}

/** The async context stack lib/internal/async_hooks.js keeps with C++; no hooks fire for the engine's own promises. */
function asyncWrap(constants: Record<string, number>) {
	const fields = new Uint32Array(9);
	const ids = new Float64Array([0, 0, 0, -1]);
	const resources: unknown[] = [];
	const forNative: Record<string, Function | undefined> = {};
	fields[constants.kCheck!] = 1;
	return {
		async_hook_fields: fields,
		async_id_fields: ids,
		execution_async_resources: resources,
		// lib pushes and pops in this stack itself, and calls on C++ only past its end: deeper than any program nests.
		async_ids_stack: new Float64Array(2 * 65536),
		pushAsyncContext: () => {
			throw new RangeError("nodecompat: the async context stack is full");
		},
		popAsyncContext: () => false,
		executionAsyncResource: (i: number) => resources[i],
		clearAsyncIdStack: () => {
			resources.length = 0;
			fields[constants.kStackLength!] = 0;
		},
		registerDestroyHook: () => {},
		queueDestroyAsyncId: () => {},
		setPromiseHooks: () => {},
		// For C++ (native/glue.ts).
		setupHooks: (hooks: Record<string, Function>) => void Object.assign(forNative, hooks),
		setCallbackTrampoline: (f: Function | undefined) => void (forNative.trampoline = f),
		forNative,
	};
}

/** process.hrtime's: the time in C++'s three 32-bit words, or as one 64-bit number. */
function processMethods() {
	const words = new Uint32Array(4);
	const big = new BigUint64Array(words.buffer, 0, 1);
	const now = () => BigInt(Math.round((clock.timeOrigin + clock.now()) * 1e3)) * 1000n;
	return {
		hrtimeBuffer: words,
		hrtime: () => {
			const t = now();
			const sec = t / 1000000000n;
			words[0] = Number(sec >> 32n);
			words[1] = Number(sec & 0xffffffffn);
			words[2] = Number(t % 1000000000n);
		},
		hrtimeBigInt: () => {
			big[0] = now();
		},
	};
}

/** The clock of a worker that may have waited for its program; Node's global is in the place of the engine's later. */
const { performance: clock, URL } = globalThis;
let zero = 0;
/** The times that lib/ has of the start, once there is one. */
let started: ((loop: boolean) => void) | undefined;
/** The program starts now. `origin`: a thread's, whose time counts from the start of the process; returned for those it starts. */
export function startClock(origin?: number): number {
	zero = origin === undefined ? clock.now() : origin - clock.timeOrigin;
	started?.(false);
	return clock.timeOrigin + zero;
}
/** The program ran to its end: its event loop begins. */
export const startLoop = (): void => started?.(true);

/** With those of getaddrinfo(), which are libuv's own. */
function uvErrors() {
	const uv = uvBinding() as any, map: Map<number, [string, string]> = uv.getErrorMap();
	for (const [n, name, text] of [
		[-3000, "ADDRFAMILY", "address family not supported"], [-3001, "AGAIN", "temporary failure"], [-3002, "BADFLAGS", "bad ai_flags value"], [-3003, "FAIL", "permanent failure"], [-3004, "FAMILY", "ai_family not supported"],
		[-3005, "CANCELED", "request canceled"], [-3006, "MEMORY", "out of memory"], [-3007, "NODATA", "no address"], [-3008, "NONAME", "unknown node or service"], [-3009, "OVERFLOW", "argument buffer overflow"],
		[-3010, "SERVICE", "service not available for socket type"], [-3011, "SOCKTYPE", "socket type not supported"], [-3013, "BADHINTS", "invalid value for hints"], [-3014, "PROTOCOL", "resolved protocol is unknown"],
	] as const) {
		map.set(n, [`EAI_${name}`, text]);
		uv[`UV_EAI_${name}`] = n;
	}
	return uv;
}

/** An address as inet_ntop() writes it, for names in certificates; undefined: it is none. */
function canonicalizeIP(ip: string): string | undefined {
	if (/^\d+(\.\d+){3}$/.test(ip)) return ip.split(".").every((n) => Number(n) < 256) ? ip.split(".").map(Number).join(".") : undefined;
	try {
		const text = new URL(`http://[${ip}]`).hostname.slice(1, -1), v4 = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(text);
		if (!v4) return text;
		const n = (parseInt(v4[1]!, 16) << 16 | parseInt(v4[2]!, 16)) >>> 0;
		return `::ffff:${[n >>> 24, n >>> 16 & 255, n >>> 8 & 255, n & 255].join(".")}`;
	} catch {
		return undefined;
	}
}

/** The 16 bytes of an IPv6 address; undefined: it is none. */
function convertIpv6StringToBuffer(ip: string): Uint8Array | undefined {
	let text: string;
	try {
		text = new URL(`http://[${ip}]`).hostname.slice(1, -1);
	} catch {
		return undefined;
	}
	const [head, tail] = text.split("::").map((half) => (half ? half.split(":") : [])), groups = [...head!, ...tail ? Array(8 - head!.length - tail.length).fill("0") : [], ...tail ?? []];
	return new Uint8Array(groups.flatMap((g) => [parseInt(g, 16) >> 8, parseInt(g, 16) & 255]));
}

/** The entries that lib/internal/perf makes itself; what V8 tells of garbage collections is not to be had. */
function perf(constants: Record<string, number>) {
	const types = ["GC", "HTTP", "HTTP2", "NET", "DNS", "QUIC"];
	const observerCounts = new Uint32Array(types.length + 2), milestones = new Float64Array(16).fill(-1);
	let observed: ((...entry: unknown[]) => void) | undefined;
	const mark = (name: string, ns: number) => (milestones[constants[`NODE_PERFORMANCE_MILESTONE_${name}`]!] = ns);
	(started = (loop) => {
		if (loop) return void mark("LOOP_START", clock.now() * 1e6);
		mark("TIME_ORIGIN", zero * 1e6);
		mark("TIME_ORIGIN_TIMESTAMP", (clock.timeOrigin + zero) * 1e3);
		const now = clock.now() * 1e6;
		["NODE_START", "V8_START", "ENVIRONMENT", "BOOTSTRAP_COMPLETE"].forEach((name, i) => mark(name, now + (i + 1) * 1e5));
	})(false);
	return {
		now: () => clock.now() - zero,
		observerCounts, milestones, markBootstrapComplete() {}, updateGarbageCollectionTracking() {},
		setupObservers: (f: typeof observed) => void (observed = f),
		notify(...entry: unknown[]) {
			const type = types.indexOf(String(entry[1]).toUpperCase());
			if (type >= 0 && observerCounts[constants[`NODE_PERFORMANCE_ENTRY_TYPE_${types[type]}`]!]) observed?.(...entry);
		},
		/** An entry of node.wasm's (native/glue.ts), whose clock starts with the worker. */
		notifyNative: (name: string, type: number, start: number, duration: number, details: unknown) => observed?.(name, types[type]!.toLowerCase(), start - zero, duration, details),
	};
}

/** What lib/v8.js reads. Of the numbers there are those a browser tells of its heap, if it does; npm sizes a cache by the limit. */
function heap() {
	const numbers = new Float64Array(14);
	return {
		heapStatisticsBuffer: numbers, heapCodeStatisticsBuffer: new Float64Array(4), heapSpaceStatisticsBuffer: new Float64Array(4), kHeapSpaces: [],
		kTotalHeapSizeIndex: 0, kTotalHeapSizeExecutableIndex: 1, kTotalPhysicalSizeIndex: 2, kTotalAvailableSize: 3, kUsedHeapSizeIndex: 4, kHeapSizeLimitIndex: 5,
		kMallocedMemoryIndex: 6, kPeakMallocedMemoryIndex: 7, kDoesZapGarbageIndex: 8, kNumberOfNativeContextsIndex: 9, kNumberOfDetachedContextsIndex: 10,
		kTotalGlobalHandlesSizeIndex: 11, kUsedGlobalHandlesSizeIndex: 12, kExternalMemoryIndex: 13,
		kCodeAndMetadataSizeIndex: 0, kBytecodeAndMetadataSizeIndex: 1, kExternalScriptSourceSizeIndex: 2, kCPUProfilerMetaDataSizeIndex: 3,
		kSpaceSizeIndex: 0, kSpaceUsedSizeIndex: 1, kSpaceAvailableSizeIndex: 2, kPhysicalSpaceSizeIndex: 3, detailLevel: { DETAILED: 1, BRIEF: 0 },
		updateHeapStatisticsBuffer: () => {
			const m = (clock as any).memory ?? { jsHeapSizeLimit: 2 ** 31, totalJSHeapSize: 0, usedJSHeapSize: 0 };
			numbers[0] = m.totalJSHeapSize;
			numbers[3] = m.jsHeapSizeLimit - m.usedJSHeapSize;
			numbers[4] = m.usedJSHeapSize;
			numbers[5] = m.jsHeapSizeLimit;
		},
		cachedDataVersionTag: () => 0, setFlagsFromString: () => {},
		isStringOneByteRepresentation: (s: string) => !/[^\0-\xff]/.test(s),
	};
}

/**
 * internalBinding(name). A binding or a name that is not written here is a
 * function that throws when it is called, so loading a module that mentions
 * it works and using it says what is missing. `data`: the constants in Node's (bundle-lib.ts). `native`: Node's C++ (native/glue.ts), which has the names it knows.
 * `platforms`: those of the event loop and the process (platform.ts), each instead of or over the one here.
 */
export function createBindings(requireLib: (id: string) => any, data: Record<string, any>, native?: (name: string) => object | undefined, platforms: Record<string, object> = {}): (name: string) => any {
	const isTypes = types();
	const u = util(isTypes, requireLib);
	/** (Not carried over promises, for which there would have to be hooks in V8; lib uses async_hooks here.) */
	let frame: unknown;
	const encodeIntoResults = new Uint32Array(2);
	const encodeInto = (s: string, to: Uint8Array): void => {
		const shared = to.buffer instanceof SharedArrayBuffer;
		const into = shared ? new Uint8Array(to.length) : to;
		const { read, written } = utf8Encoder.encodeInto(s, into);
		if (shared) to.set(into.subarray(0, written));
		encodeIntoResults[0] = read;
		encodeIntoResults[1] = written;
	};
	const utf8Decoders = [0, 1, 2, 3].map((n) => new TextDecoder("utf-8", { ignoreBOM: !!(n & 1), fatal: !!(n & 2) }));
	const decodeUTF8 = (b: ArrayBufferView | ArrayBufferLike, ignoreBOM: boolean, fatal: boolean): string => {
		if (!ArrayBuffer.isView(b) && !isTypes.isAnyArrayBuffer!(b)) throw Object.assign(new TypeError('The "list" argument must be an instance of SharedArrayBuffer, ArrayBuffer or ArrayBufferView.'), { code: "ERR_INVALID_ARG_TYPE" });
		try {
			return utf8Decoders[(ignoreBOM ? 1 : 0) | (fatal ? 2 : 0)]!.decode(plainBytes(b));
		} catch {
			throw invalidData("utf-8");
		}
	};
	const known: Record<string, any> = {
		types: isTypes,
		util: u,
		symbols: symbolTable(),
		async_wrap: asyncWrap(data.async_wrap.constants),
		process_methods: processMethods(),
		performance: perf(data.performance?.constants),
		diagnostics_channel: { subscribers: new Uint32Array(1024), linkNativeChannel: () => {}, notifyChannelStateChange: () => {} },
		buffer: buffer(),
		string_decoder: stringDecoder(),
		zlib: zlibBinding(),
		serdes: serdesBinding(isTypes, (b) => requireLib("buffer").Buffer.from(b.buffer, b.byteOffset, b.length)),
		ipc_serdes: ipcSerdes(isTypes, (b) => requireLib("buffer").Buffer.from(b.buffer, b.byteOffset, b.length)),
		v8: heap(),
		// url.format(new URL(...), options).
		url: {
			format: (href: string, fragment: boolean, _unicode: boolean, search: boolean, auth: boolean) => {
				const u = new URL(href);
				if (!fragment) u.hash = "";
				if (!search) u.search = "";
				if (!auth) u.username = u.password = "";
				return u.href;
			},
		},
		// What lib/os.js reads as it loads; the program's `os` is platform.ts's and the runtime's.
		os: { getOSInformation: () => ["Linux", "unkernel", "7.3.0", "aarch64"], getAvailableParallelism: () => 1, getHomeDirectory: () => "/", getHostname: () => "unkernel", getUptime: () => 0, getTotalMem: () => 2 ** 30, getFreeMem: () => 2 ** 29, getLoadAvg: () => {}, getCPUs: () => [], getInterfaceAddresses: () => [], getUserInfo: () => ({}), setPriority: () => 0, getPriority: () => 0 },
		credentials: { safeGetenv: () => undefined },
		config: { hasIntl: !!native, hasSmallICU: false, hasInspector: false, hasTracing: false, noBrowserGlobals: false, bits: 64, hasOpenSSL: !!native, openSSLIsBoringSSL: false, isDebugBuild: false, hasNodeOptions: true, fipsMode: false },
		errors: {
			setPrepareStackTraceCallback: () => {}, setGetSourceMapErrorSource: () => {}, setSourceMapsEnabled: () => {}, setMaybeCacheGeneratedSourceMap: () => {},
			setEnhanceStackForFatalException: () => {}, setNoSideEffects: () => {}, getErrorSourcePositions: () => undefined, noSideEffectsToString: String,
			triggerUncaughtException: (e: unknown) => { throw e; }, exitCodes: { kNoFailure: 0, kGenericUserError: 1 }, kNoOverride: 0,
		},
		// What internal/modules/helpers reads as it loads. There is no compile cache here.
		modules: { compileCacheStatus: ["FAILED", "ENABLED", "ALREADY_ENABLED", "DISABLED"] },
		messaging: { structuredClone: (v: unknown, o?: any) => structuredClone(v, o), markAsUntransferable: () => {}, setDeserializerCreateObjectFunction: () => {}, broadcastChannel: undefined, DOMException: globalThis.DOMException },
		icu: icuBinding(() => requireLib("buffer").Buffer),
		wasm_web_api: wasmWebApi(),
		async_context_frame: { getContinuationPreservedEmbedderData: () => frame, setContinuationPreservedEmbedderData: (v: unknown) => void (frame = v) },
		// Of the main thread; threads.ts has the rest.
		worker: {
			isMainThread: true, isInternalThread: false, ownsProcessState: true, threadId: 0, threadName: "", resourceLimits: new Float64Array(4), getEnvMessagePort: () => known.worker.envPort,
			kMaxYoungGenerationSizeMb: 0, kMaxOldGenerationSizeMb: 1, kCodeRangeSizeMb: 2, kStackSizeMb: 3, kTotalResourceLimitCount: 4,
		},
		// Every error of the platform's libuv, as the guest names them (errname, getErrorMap).
		uv: uvErrors(),
		cares_wrap: { canonicalizeIP, convertIpv6StringToBuffer },
		mksnapshot: { setSerializeCallback: () => {}, setDeserializeCallback: () => {}, setDeserializeMainFunction: () => {}, isBuildingSnapshotBuffer: [0] },
		options: { getCLIOptionsValues: () => known.options.values ?? {}, // (platform.ts, once there is a program)
			 getCLIOptionsInfo: () => known.options.info(), info: () => ({ options: new Map(), aliases: new Map() }), table: () => requireLib("internal/nodecompat/options"), getOptionsAsFlags: () => [], getEmbedderOptions: () => ({}), getEnvOptionsInputType: () => new Map(), getNamespaceOptionsInputType: () => new Map(), envSettings: {}, types: {}, noGlobalSearchPaths: false, shouldNotRegisterESMLoader: false },
		trace_events: { trace: () => {}, isTraceCategoryEnabled: () => false, getCategoryEnabledBuffer: () => new Uint8Array(1), setTraceCategoryStateUpdateHandler: () => {}, getEnabledCategories: () => undefined, createTracing: () => undefined },
		encoding_binding: { toASCII: (s: string) => domainToASCII(s), toUnicode: (s: string) => (native && s.includes("xn--") ? (native("url") as any).domainToUnicode(s) : s), decodeLatin1: (b: ArrayBufferView) => decode.latin1!(u8(b)), hasConverter: () => false, encodeIntoResults, encodeInto, encodeUtf8String: (s: string) => utf8Encoder.encode(s), decodeUTF8 },
	};
	for (const [name, b] of Object.entries(platforms)) known[name] = known[name] ? Object.assign(known[name], b) : b; // (tickInfo's getters stay)
	const missing = (path: string): any =>
		new Proxy(function () {}, {
			get: (_, k) => (k === "prototype" ? {} : typeof k === "symbol" || k === "then" ? undefined : missing(`${path}.${k}`)),
			apply: () => {
				throw new Error(`nodecompat: ${path} is not available in the browser`);
			},
			construct: () => {
				throw new Error(`nodecompat: ${path} is not available in the browser`);
			},
		});
	const cache = new Map<string, any>();
	for (const [name, b] of Object.entries(data)) known[name] = Object.defineProperties({ ...b }, Object.getOwnPropertyDescriptors(known[name] ?? {}));
	if (native) {
		// Those of C++ that every program's modules mention and few use: its module starts when they do.
		const later = (name: string) => {
			let b: any;
			return new Proxy({}, { get: (_, k) => (b ??= native(name)!)[k], has: (_, k) => k in (b ??= native(name)!) });
		};
		for (const name of ["url", "blob"]) {
			const b = later(name);
			cache.set(name, b);
		}
		const histogram = later("histogram") as any;
		for (const name of ["Histogram", "createELDHistogram", "createSlidingWindowHistogram", "SlidingWindowHistogram"])
			Object.defineProperty(known.performance, name, { get: () => histogram[name], enumerable: true, configurable: true });
	}
	return (name: string) => {
		let b = cache.get(name);
		if (!b && (b = native?.(name))) cache.set(name, b);
		if (!b) {
			const own = known[name] ?? {};
			b = new Proxy(own, { get: (t, k) => (k in t || typeof k === "symbol" ? t[k] : missing(`internalBinding('${name}').${k}`)) });
			cache.set(name, b);
		}
		return b;
	};
}
