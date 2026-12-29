// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// internalBinding("serdes") in JavaScript: V8's serialization of values
// (value-serializer.cc, version 15 of the format), under Node's lib/v8.js.
// node:test passes its results between processes in it. What JavaScript
// cannot see is left out: a proxy is written as the object it shows, and an
// array counts as sparse if it has holes, not by how the engine keeps it. A
// view that follows the length of its buffer is written with the one it has.

const VERSION = 15;
/** By bit, as V8 numbers them; "l" is an option of its own. */
const REGEXP_FLAGS = "gimyusldv";
const ERROR_TAGS: Record<string, string> = { EvalError: "E", RangeError: "R", ReferenceError: "F", SyntaxError: "S", TypeError: "T", URIError: "U" };
const VIEWS: [string, string][] = [
	["b", "Int8Array"], ["B", "Uint8Array"], ["C", "Uint8ClampedArray"], ["w", "Int16Array"], ["W", "Uint16Array"], ["d", "Int32Array"], ["D", "Uint32Array"],
	["h", "Float16Array"], ["f", "Float32Array"], ["F", "Float64Array"], ["q", "BigInt64Array"], ["Q", "BigUint64Array"], ["?", "DataView"],
];
const VIEW_LENGTH_TRACKING = 1, VIEW_RESIZABLE = 2;

type Test = (v: unknown) => boolean;
const isIndex = (key: string): boolean => String(+key >>> 0) === key && +key < 2 ** 32 - 1;
const failure = (code: string, message: string, Type: ErrorConstructor = Error) => Object.assign(new Type(message), { code });

/** `types`: internalBinding("types"). `toBuffer`: a Buffer of bytes. */
export function serdesBinding(types: Record<string, Test>, toBuffer: (bytes: Uint8Array) => Uint8Array) {
	const is = (name: string, v: unknown): boolean => types[name]!(v);

	class Serializer {
		#bytes = new Uint8Array(256);
		#size = 0;
		#ids = new Map<object, number>();
		#transferred = new Map<object, number>();
		#hostViews = false;

		#room(n: number): number {
			const at = this.#size;
			this.#size += n;
			if (this.#size > this.#bytes.length) {
				const bytes = new Uint8Array(Math.max(this.#size, this.#bytes.length * 2));
				bytes.set(this.#bytes.subarray(0, at));
				this.#bytes = bytes;
			}
			return at;
		}
		#tag(c: string): void {
			const at = this.#room(1);
			this.#bytes[at] = c.charCodeAt(0);
		}
		#raw(b: Uint8Array): void {
			const at = this.#room(b.length);
			this.#bytes.set(b, at);
		}
		/** Up to 2 ** 53. */
		#varint(n: number): void {
			for (; n > 127; n = Math.floor(n / 128)) this.#byte((n % 128) | 128);
			this.#byte(n);
		}
		#byte(n: number): void {
			const at = this.#room(1);
			this.#bytes[at] = n;
		}
		#double(n: number): void {
			const at = this.#room(8);
			new DataView(this.#bytes.buffer).setFloat64(at, n, true);
		}
		#string(s: string): void {
			let wide = false;
			for (let i = 0; i < s.length && !wide; i++) wide = s.charCodeAt(i) > 255;
			if (!wide) {
				this.#tag('"');
				this.#varint(s.length);
				const at = this.#room(s.length);
				for (let i = 0; i < s.length; i++) this.#bytes[at + i] = s.charCodeAt(i);
				return;
			}
			const length = s.length * 2;
			// The characters are at an even place.
			let digits = 1;
			for (let n = length; n > 127; n = Math.floor(n / 128)) digits++;
			if ((this.#size + 1 + digits) & 1) this.#byte(0);
			this.#tag("c");
			this.#varint(length);
			const at = this.#room(length);
			const view = new DataView(this.#bytes.buffer);
			for (let i = 0; i < s.length; i++) view.setUint16(at + 2 * i, s.charCodeAt(i), true);
		}
		#number(n: number): void {
			if ((n | 0) === n && !Object.is(n, -0)) {
				this.#tag("I");
				this.#varint(((n << 1) ^ (n >> 31)) >>> 0);
			} else {
				this.#tag("N");
				this.#double(n);
			}
		}
		#bigint(n: bigint): void {
			const words: number[] = [];
			for (let rest = n < 0n ? -n : n; rest; rest >>= 8n) words.push(Number(rest & 255n));
			while (words.length % 8) words.push(0);
			this.#varint((n < 0n ? 1 : 0) + words.length * 2);
			this.#raw(Uint8Array.from(words));
		}
		#refuse(what: unknown): never {
			const text = typeof what === "function" || typeof what === "symbol" ? String(what) : `#<${(what as object)?.constructor?.name || "Object"}>`;
			const { _getDataCloneError: error } = this as any;
			throw (error as Function).call(this, `${text} could not be cloned.`);
		}
		#value(v: unknown): void {
			switch (typeof v) {
				case "undefined": return this.#tag("_");
				case "boolean": return this.#tag(v ? "T" : "F");
				case "number": return this.#number(v);
				case "bigint":
					this.#tag("Z");
					return this.#bigint(v);
				case "string": return this.#string(v);
				case "symbol": return this.#refuse(v);
			}
			if (v === null) return this.#tag("0");
			const o = v as object;
			// A view is written after its buffer.
			if (ArrayBuffer.isView(o) && !this.#hostViews && !this.#ids.has(o)) this.#object(o.buffer);
			this.#object(o);
		}
		#object(o: object): void {
			const known = this.#ids.get(o);
			if (known !== undefined) {
				this.#tag("^");
				return this.#varint(known);
			}
			this.#ids.set(o, this.#ids.size);
			if (typeof o === "function" || is("isProxy", o)) return this.#refuse(o);
			if (Array.isArray(o)) return this.#array(o);
			if (ArrayBuffer.isView(o)) return this.#hostViews ? this.#host(o) : this.#view(o);
			if (is("isArrayBuffer", o)) return this.#buffer(o as ArrayBuffer);
			if (is("isSharedArrayBuffer", o)) {
				const get = (this as any)._getSharedArrayBufferId;
				if (typeof get !== "function") return this.#refuse(o);
				this.#tag("u");
				return this.#varint(get.call(this, o) >>> 0);
			}
			if (is("isDate", o)) {
				this.#tag("D");
				return this.#double(Date.prototype.getTime.call(o));
			}
			if (is("isBoxedPrimitive", o)) return this.#boxed(o);
			if (is("isRegExp", o)) {
				const { source, flags } = o as RegExp;
				this.#tag("R");
				this.#string(source);
				let bits = 0;
				for (const f of flags) bits |= 1 << REGEXP_FLAGS.indexOf(f);
				return this.#varint(bits);
			}
			if (is("isMap", o)) {
				const entries = [...Map.prototype.entries.call(o)];
				this.#tag(";");
				for (const [key, value] of entries) {
					this.#value(key);
					this.#value(value);
				}
				this.#tag(":");
				return this.#varint(entries.length * 2);
			}
			if (is("isSet", o)) {
				const values = [...Set.prototype.values.call(o)];
				this.#tag("'");
				for (const value of values) this.#value(value);
				this.#tag(",");
				return this.#varint(values.length);
			}
			if (["isPromise", "isWeakMap", "isWeakSet", "isGeneratorObject", "isMapIterator", "isSetIterator"].some((t) => is(t, o)) || o instanceof WeakRef) return this.#refuse(o);
			// (For messaging.ts; lib/v8.js has no such methods.)
			const { _isHostObject: isHost, _getWasmModuleId: moduleId } = this as any;
			if (isHost?.call(this, o)) return this.#host(o);
			if (is("isNativeError", o)) return this.#error(o as Error);
			if (moduleId && (o instanceof WebAssembly.Module || (o instanceof WebAssembly.Memory && o.buffer instanceof SharedArrayBuffer))) {
				this.#tag("w");
				return this.#varint(moduleId.call(this, o));
			}
			this.#tag("o");
			const n = this.#properties(o, Object.keys(o));
			this.#tag("{");
			this.#varint(n);
		}
		/** Those that are still there when it is their turn: a getter may take others away. */
		#properties(o: object, keys: string[]): number {
			let n = 0;
			for (const key of keys) {
				if (!Object.prototype.propertyIsEnumerable.call(o, key)) continue;
				const value = (o as any)[key];
				if (isIndex(key)) this.#number(+key);
				else this.#string(key);
				this.#value(value);
				n++;
			}
			return n;
		}
		#array(a: unknown[]): void {
			const { length } = a;
			let dense = true;
			for (let i = 0; i < length && dense; i++) dense = Object.hasOwn(a, i);
			this.#tag(dense ? "A" : "a");
			this.#varint(length);
			if (dense) for (let i = 0; i < length; i++) {
				if (i < a.length && Object.hasOwn(a, i)) this.#value(a[i]);
				else this.#tag("-");
			}
			const n = this.#properties(a, dense ? Object.keys(a).filter((k) => !isIndex(k)) : Object.keys(a));
			this.#tag(dense ? "$" : "@");
			this.#varint(n);
			this.#varint(length);
		}
		#boxed(o: object): void {
			const v = is("isNumberObject", o) ? Number.prototype.valueOf.call(o) : is("isStringObject", o) ? String.prototype.valueOf.call(o)
				: is("isBooleanObject", o) ? Boolean.prototype.valueOf.call(o) : is("isBigIntObject", o) ? BigInt.prototype.valueOf.call(o) : undefined;
			switch (typeof v) {
				case "boolean": return this.#tag(v ? "y" : "x");
				case "number":
					this.#tag("n");
					return this.#double(v);
				case "bigint":
					this.#tag("z");
					return this.#bigint(v);
				case "string":
					this.#tag("s");
					return this.#string(v);
			}
			this.#refuse(o);
		}
		#buffer(b: ArrayBuffer): void {
			const id = this.#transferred.get(b);
			if (id !== undefined) {
				this.#tag("t");
				return this.#varint(id);
			}
			if (b.detached) throw (this as any)._getDataCloneError("An ArrayBuffer is detached and could not be cloned.");
			this.#tag(b.resizable ? "~" : "B");
			this.#varint(b.byteLength);
			if (b.resizable) this.#varint(b.maxByteLength);
			this.#raw(new Uint8Array(b));
		}
		#view(v: ArrayBufferView): void {
			const name = (v as any)[Symbol.toStringTag] as string;
			this.#tag("V");
			this.#tag(VIEWS.find(([, n]) => n === name)![0]);
			this.#varint(v.byteOffset);
			this.#varint(v.byteLength);
			this.#varint((v.buffer as ArrayBuffer).resizable ? VIEW_RESIZABLE : 0);
		}
		#error(e: Error): void {
			const own = (name: string) => Object.getOwnPropertyDescriptor(e, name);
			this.#tag("r");
			const kind = ERROR_TAGS[String(e.name)];
			if (kind) this.#tag(kind);
			const message = own("message");
			if (message && "value" in message) {
				this.#tag("m");
				this.#string(String(message.value));
			}
			const { stack } = e;
			if (typeof stack === "string") {
				this.#tag("s");
				this.#string(stack);
			}
			const cause = own("cause");
			if (cause && "value" in cause) {
				this.#tag("c");
				this.#value(cause.value);
			}
			this.#tag(".");
		}
		#host(o: object): void {
			this.#tag("\\");
			const write = (this as any)._writeHostObject;
			if (typeof write !== "function") throw failure("ERR_METHOD_NOT_IMPLEMENTED", "The _writeHostObject() method is not implemented", TypeError);
			write.call(this, o);
		}

		writeHeader(): void {
			this.#byte(0xff);
			this.#varint(VERSION);
		}
		writeValue(v: unknown): boolean {
			this.#value(v);
			return true;
		}
		releaseBuffer(): Uint8Array {
			const bytes = this.#bytes.slice(0, this.#size);
			this.#bytes = new Uint8Array(256);
			this.#size = 0;
			return toBuffer(bytes);
		}
		transferArrayBuffer(id: number, b: object): void { this.#transferred.set(b, id >>> 0); }
		writeUint32(n: number): void { this.#varint(n >>> 0); }
		writeUint64(high: number, low: number): void {
			let n = (BigInt(high >>> 0) << 32n) | BigInt(low >>> 0);
			for (; n > 127n; n >>= 7n) this.#byte(Number(n & 127n) | 128);
			this.#byte(Number(n));
		}
		writeDouble(n: number): void { this.#double(+n); }
		writeRawBytes(b: ArrayBufferView | ArrayBuffer): void {
			if (!ArrayBuffer.isView(b) && !is("isAnyArrayBuffer", b)) throw failure("ERR_INVALID_ARG_TYPE", "source must be a TypedArray or a DataView", TypeError);
			this.#raw(ArrayBuffer.isView(b) ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength) : new Uint8Array(b));
		}
		_setTreatArrayBufferViewsAsHostObjects(on: boolean): void { this.#hostViews = !!on; }
	}

	class Deserializer {
		buffer: ArrayBufferView;
		#bytes: Uint8Array;
		#at = 0;
		#version = 0;
		#objects: unknown[] = [];
		#transferred = new Map<number, unknown>();

		constructor(buffer: ArrayBufferView) {
			if (!ArrayBuffer.isView(buffer)) throw failure("ERR_INVALID_ARG_TYPE", "buffer must be a TypedArray or a DataView", TypeError);
			this.buffer = buffer;
			this.#bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
		}
		#bad(): never { throw new Error("Unable to deserialize cloned data."); }
		#byte(): number { return this.#at < this.#bytes.length ? this.#bytes[this.#at++]! : this.#bad(); }
		/** The next tag, over what is there to put a string in its place. */
		#peek(): string {
			while (this.#at < this.#bytes.length && !this.#bytes[this.#at]) this.#at++;
			return this.#at < this.#bytes.length ? String.fromCharCode(this.#bytes[this.#at]!) : "";
		}
		#tag(): string {
			const t = this.#peek();
			if (!t) this.#bad();
			this.#at++;
			return t;
		}
		#varint(): number {
			let n = 0, b: number;
			for (let unit = 1; ; unit *= 128) {
				b = this.#byte();
				n += (b & 127) * unit;
				if (b < 128) return n;
			}
		}
		#uint(): number { return this.#varint() % 2 ** 32; }
		#take(n: number): Uint8Array {
			if (n > this.#bytes.length - this.#at) this.#bad();
			return this.#bytes.subarray(this.#at, (this.#at += n));
		}
		#double(): number {
			const b = this.#take(8);
			return new DataView(b.buffer, b.byteOffset, 8).getFloat64(0, true);
		}
		#bigint(): bigint {
			const bits = this.#uint();
			let n = 0n;
			const b = this.#take(bits >>> 1);
			for (let i = b.length; i--; ) n = (n << 8n) | BigInt(b[i]!);
			return bits & 1 ? -n : n;
		}
		#text(tag: string): string {
			const b = this.#take(this.#uint());
			if (tag === "S") return new TextDecoder().decode(b.slice());
			if (tag === "c" && b.length % 2) this.#bad();
			let s = "";
			const codes: number[] = [];
			for (let i = 0; i < b.length; i += tag === "c" ? 2 : 1) {
				codes.push(tag === "c" ? b[i]! | (b[i + 1]! << 8) : b[i]!);
				if (codes.length === 8192) s += String.fromCharCode(...codes.splice(0));
			}
			return s + String.fromCharCode(...codes);
		}
		#string(): string {
			const t = this.#tag();
			return t === '"' || t === "c" || t === "S" ? this.#text(t) : this.#bad();
		}
		/** An object that others may refer to by its number: from before its content is read. */
		#made<T>(o: T, id = this.#objects.length): T { return (this.#objects[id] = o); }
		#value(): unknown {
			const tag = this.#tag();
			switch (tag) {
				case "?": // how many objects there will be, of old versions
					this.#uint();
					return this.#value();
				case "_": return undefined;
				case "0": return null;
				case "T": return true;
				case "F": return false;
				case "I": {
					const n = this.#uint();
					return (n >>> 1) ^ -(n & 1);
				}
				case "U": return this.#uint();
				case "N": return this.#double();
				case "Z": return this.#bigint();
				case '"': case "c": case "S": return this.#text(tag);
				case "^": {
					const id = this.#uint();
					if (!(id in this.#objects)) this.#bad();
					return this.#viewOf(this.#objects[id]);
				}
				case "o": {
					const o = this.#made({});
					if (this.#properties(o, "{") !== this.#uint()) this.#bad();
					return o;
				}
				case "A": case "a": return this.#array(tag === "A");
				case "D": return this.#made(new Date(this.#double()));
				case "y": case "x": return this.#made(Object(tag === "y"));
				case "n": return this.#made(Object(this.#double()));
				case "z": return this.#made(Object(this.#bigint()));
				case "s": return this.#made(Object(this.#string()));
				case "R": {
					const source = this.#string(), bits = this.#uint();
					return this.#made(new RegExp(source, [...REGEXP_FLAGS].filter((_, i) => bits & (1 << i)).join("")));
				}
				case ";": {
					const m = this.#made(new Map());
					let n = 0;
					for (; this.#peek() !== ":"; n += 2) {
						const key = this.#value();
						m.set(key, this.#value());
					}
					this.#at++;
					return n === this.#uint() ? m : this.#bad();
				}
				case "'": {
					const s = this.#made(new Set());
					let n = 0;
					for (; this.#peek() !== ","; n++) s.add(this.#value());
					this.#at++;
					return n === this.#uint() ? s : this.#bad();
				}
				case "B": case "~": {
					const id = this.#objects.push(undefined) - 1;
					const length = this.#uint(), max = tag === "~" ? this.#uint() : undefined;
					const b = max === undefined ? new ArrayBuffer(length) : new ArrayBuffer(length, { maxByteLength: max });
					new Uint8Array(b).set(this.#take(length));
					return this.#viewOf(this.#made(b, id));
				}
				case "t": {
					const b = this.#transferred.get(this.#uint());
					return b ? this.#viewOf(this.#made(b)) : this.#bad();
				}
				case "u": {
					const get = (this as any)._getSharedArrayBufferFromId, id = this.#uint();
					const b = this.#transferred.get(id) ?? (typeof get === "function" ? get.call(this, id) : undefined);
					return b ? this.#viewOf(this.#made(b)) : this.#bad();
				}
				case "w": return this.#made((this as any)._getWasmModuleFromId?.(this.#uint()) ?? this.#bad());
				case "r": return this.#error();
				case "\\": {
					const id = this.#objects.push(undefined) - 1;
					const read = (this as any)._readHostObject;
					if (typeof read !== "function") throw failure("ERR_METHOD_NOT_IMPLEMENTED", "The _readHostObject() method is not implemented", TypeError);
					return this.#made(read.call(this), id);
				}
			}
			return this.#bad();
		}
		#properties(o: any, end: string): number {
			for (let n = 0; ; n++) {
				if (this.#peek() === end) {
					this.#at++;
					return n;
				}
				const key = this.#value();
				if (typeof key !== "string" && typeof key !== "number") this.#bad();
				Object.defineProperty(o, key as string, { value: this.#value(), configurable: true, enumerable: true, writable: true });
			}
		}
		#array(dense: boolean): unknown[] {
			const length = this.#uint();
			if (dense && length > this.#bytes.length - this.#at) this.#bad();
			const a: unknown[] = this.#made([]);
			a.length = length;
			if (dense) for (let i = 0; i < length; i++) {
				if (this.#peek() === "-") this.#at++;
				else a[i] = this.#value();
			}
			const n = this.#properties(a, dense ? "$" : "@");
			return n === this.#uint() && length === this.#uint() ? a : this.#bad();
		}
		/** The view that may follow its buffer. */
		#viewOf(b: unknown): unknown {
			if (!is("isAnyArrayBuffer", b) || this.#peek() !== "V") return b;
			this.#at++;
			const sub = this.#tag(), offset = this.#uint(), length = this.#uint(), flags = this.#version >= 14 ? this.#uint() : 0;
			const Type = (globalThis as any)[VIEWS.find(([t]) => t === sub)?.[1] ?? this.#bad()];
			const size = Type.BYTES_PER_ELEMENT ?? 1;
			if (offset % size || length % size || offset + length > (b as ArrayBuffer).byteLength) this.#bad();
			return this.#made(flags & VIEW_LENGTH_TRACKING ? new Type(b, offset) : new Type(b, offset, length / size));
		}
		#error(): Error {
			const id = this.#objects.push(undefined) - 1;
			let Type: any = Error, message: string | undefined, stack: string | undefined, cause: { cause: unknown } | undefined;
			for (let t = this.#tag(); t !== "."; t = this.#tag()) {
				if (t === "m") message = this.#string();
				else if (t === "s") stack = this.#string();
				else if (t === "c") cause = { cause: this.#value() };
				else Type = (globalThis as any)[Object.keys(ERROR_TAGS).find((name) => ERROR_TAGS[name] === t) ?? this.#bad()];
			}
			const e = message === undefined ? new Type(undefined, cause) : new Type(message, cause);
			Object.defineProperty(e, "stack", { value: stack, configurable: true, writable: true });
			return this.#made(e, id);
		}

		readHeader(): boolean {
			if (this.#bytes[this.#at] === 0xff && this.#bytes.length > this.#at + 1) {
				this.#at++;
				this.#version = this.#uint();
				if (this.#version <= VERSION) return true;
			}
			throw new Error("Unable to deserialize cloned data due to invalid or unsupported version.");
		}
		readValue(): unknown { return this.#value(); }
		getWireFormatVersion(): number { return this.#version; }
		transferArrayBuffer(id: number, b: unknown): void { this.#transferred.set(id >>> 0, b); }
		#read<T>(name: string, get: () => T): T {
			try {
				return get();
			} catch {
				throw new Error(`${name}() failed`);
			}
		}
		readUint32(): number { return this.#read("ReadUint32", () => this.#uint()); }
		readUint64(): [number, number] {
			return this.#read("ReadUint64", () => {
				let n = 0n, b: number, shift = 0n;
				do {
					b = this.#byte();
					n |= BigInt(b & 127) << shift;
					shift += 7n;
				} while (b > 127);
				return [Number((n >> 32n) & 0xffffffffn), Number(n & 0xffffffffn)];
			});
		}
		readDouble(): number { return this.#read("ReadDouble", () => this.#double()); }
		/** Where they are, in `buffer`. */
		_readRawBytes(length: number): number {
			return this.#read("ReadRawBytes", () => this.#take(length).byteOffset - this.#bytes.byteOffset);
		}
	}
	return { Serializer, Deserializer };
}

/** internalBinding("ipc_serdes"): the messages of child processes and cluster's workers, as Node's C++ writes them (node_ipc_serdes.cc). */
export function ipcSerdes(types: Record<string, Test>, toBuffer: (bytes: Uint8Array) => Uint8Array) {
	const { Serializer, Deserializer } = serdesBinding(types, (b) => b) as { Serializer: any; Deserializer: any };
	const VIEWS: any[] = [Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array, Float32Array, Float64Array, DataView, undefined, BigInt64Array, BigUint64Array, (globalThis as any).Float16Array];
	const BUFFER = 10, state = (message: string) => Object.assign(new Error(message), { code: "ERR_INVALID_STATE" });
	return {
		serialize(value: unknown, Buffer: unknown): Uint8Array {
			const s = new Serializer();
			s._setTreatArrayBufferViewsAsHostObjects(true);
			s._getDataCloneError = Error;
			s._writeHostObject = (o: any) => {
				if (!ArrayBuffer.isView(o)) {
					s.writeUint32(1);
					return s.writeValue({ ...o });
				}
				const index = o.constructor === Buffer ? BUFFER : VIEWS.findIndex((c, i) => c && (i === 9 ? types.isDataView!(o) : Object.prototype.toString.call(o) === `[object ${c.name}]`));
				if (index < 0) throw state("Unserializable host object");
				s.writeUint32(0);
				s.writeUint32(index);
				s.writeUint32(o.byteLength);
				s.writeRawBytes(new Uint8Array(o.buffer, o.byteOffset, o.byteLength));
			};
			s.writeRawBytes(new Uint8Array(4));
			s.writeHeader();
			s.writeValue(value);
			const out = toBuffer(s.releaseBuffer());
			new DataView(out.buffer, out.byteOffset).setUint32(0, out.length - 4);
			return out;
		},
		deserialize(from: Uint8Array): unknown {
			const r = new Deserializer(from);
			r._readHostObject = () => {
				const tag = r.readUint32();
				if (tag === 1) {
					const value = r.readValue();
					if (typeof value !== "object" || !value) throw state("Host object must be an object");
					return value;
				}
				if (tag) throw state("Invalid host object tag");
				const index: number = r.readUint32(), size: number = r.readUint32(), at = from.byteOffset + r._readRawBytes(size);
				if (index === BUFFER) return toBuffer(new Uint8Array(from.buffer, at, size));
				const View = VIEWS[index];
				if (!View) throw state("Invalid host object type index");
				const element = View.BYTES_PER_ELEMENT ?? 1, own = at % element !== 0;
				return new View(own ? from.buffer.slice(at, at + size) : from.buffer, own ? 0 : at, size / element);
			};
			r.readHeader();
			return r.readValue();
		},
	};
}
