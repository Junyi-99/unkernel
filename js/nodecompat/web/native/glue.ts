// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The JavaScript under shim/v8/v8.h: V8's interface as Node's C++ (build.ts,
// a WebAssembly module) uses it, on the engine that runs this. Values are
// kept in a table for C++, which has their places as handles: even numbers
// for those of a HandleScope, odd ones for Global. No Node or DOM APIs here.

import { privateSymbol } from "../private.ts";

export interface NativeDeps {
	module: WebAssembly.Module;
	/** lib/'s own, with the bindings written in JavaScript (lib.ts). */
	require(id: string): any;
	internalBinding(name: string): any;
	/** Run it in a later turn of the event loop, which waits for it if `ref`. */
	later(run: () => void, ref: boolean): void;
	/** Run it after some milliseconds and then every `repeat`, until what this returns is called; the program does not wait for it. */
	timer(run: () => void, after: number, repeat: number): () => void;
	/** An exception that no JavaScript is there to catch. */
	uncaught(e: unknown): void;
	/** The module found itself in a state that must not be (CHECK, abort()): there is no going on. */
	aborted(why: string): never;
	emitWarning(text: string, type?: string, code?: string): void;
	/** What lib/'s bootstrap gives C++ by the names of env_properties.h. */
	value(name: string): unknown;
	stderr(text: string): void;
}

export interface Native {
	binding(name: string): any;
	/** The name of the class of an object of C++; undefined: it is none. */
	typeOf(o: object): string | undefined;
	/** Process options that the C++ looks at (kw_option). */
	option(which: "openssl-ca" | "legacy-provider" | "system-ca" | "insecure-http-parser", on: boolean): void;
}

/** V8's internal fields, on whatever object a constructor made: a private field put on it. */
class Holder {
	constructor(o: object) {
		return o;
	}
}
interface Slots { template: Template | undefined; pointers: Uint32Array; values: unknown[] }
class Fields extends Holder {
	#slots: Slots;
	constructor(o: object, slots: Slots) {
		super(o);
		this.#slots = slots;
	}
	static of(o: any): Slots | undefined {
		return o !== null && (typeof o === "object" || typeof o === "function") && #slots in o ? o.#slots : undefined;
	}
}

type Prop = [key: PropertyKey, value: unknown, attributes: number] | [key: PropertyKey, getter: Template | undefined, attributes: number, setter: Template | undefined];
class ObjectTemplate {
	props: Prop[] = [];
	fields = 0;
	of: Template | undefined;
}
/** A FunctionTemplate. */
class Template {
	callback: number;
	data: unknown;
	length: number;
	signature: Template | undefined;
	name: string | undefined;
	parent: Template | undefined;
	statics = new ObjectTemplate();
	proto = new ObjectTemplate();
	instance = new ObjectTemplate();
	/** Something was asked of what it constructs. */
	constructs = false;
	made: Function | undefined;
	constructor(callback: number, data: unknown, length: number, signature: Template | undefined) {
		this.callback = callback;
		this.data = data;
		this.length = length;
		this.signature = signature;
		this.instance.of = this;
	}
}
class External {
	pointer: number;
	constructor(pointer: number) {
		this.pointer = pointer;
	}
}
/** An ArrayBuffer that is the module's memory. */
class Shared {
	pointer: number;
	byteLength: number;
	constructor(pointer: number, byteLength: number) {
		this.pointer = pointer;
		this.byteLength = byteLength;
	}
}

const { apply, construct, defineProperty } = Reflect;
/** The engine's own: the globals become those made of this (platform.ts). */
const { crypto: webCrypto, performance: clock } = globalThis;
const typedTag = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), Symbol.toStringTag)!.get!;
const typed = (v: unknown): string | undefined => apply(typedTag, v, []);
const isObject = (v: unknown): boolean => (typeof v === "object" && v !== null) || typeof v === "function";
const isInt = (v: unknown, low: number, high: number) => typeof v === "number" && v >= low && v <= high && Math.trunc(v) === v && !Object.is(v, -0);

/** The names internalBinding() gives from the module; async_wrap's state is lib/'s own (bindings.ts). */
export const bindingsOf = (module: WebAssembly.Module): string[] =>
	WebAssembly.Module.exports(module).flatMap(({ name }) => /^context_(?!async_wrap$)(\w+)$/.exec(name)?.[1] ?? []);

export function createNative(d: NativeDeps): Native {
	const types = d.internalBinding("types");
	const privates = new WeakSet<symbol>(), registry = new Set<symbol>();
	const isPrivate = (v: unknown) => typeof v === "symbol" && (registry.has(v) || privates.has(v));

	// -- Memory
	const memory = new WebAssembly.Memory({ initial: 512, maximum: 32768, shared: true });
	let u8 = new Uint8Array(memory.buffer), u32 = new Uint32Array(memory.buffer);
	const refresh = () => {
		u8 = new Uint8Array(memory.buffer);
		u32 = new Uint32Array(memory.buffer);
	};
	const m8 = () => (u8.buffer !== memory.buffer && refresh(), u8);
	const m32 = () => (u32.buffer !== memory.buffer && refresh(), u32);
	const decoder = new TextDecoder("utf-8", { ignoreBOM: true }), encoder = new TextEncoder();
	const utf8 = (p: number, n: number): string => {
		const m = m8();
		if (n < 24) {
			let s = "";
			for (let i = 0; i < n; i++) {
				const c = m[p + i]!;
				if (c > 127) return decoder.decode(m.slice(p, p + n));
				s += String.fromCharCode(c);
			}
			return s;
		}
		return decoder.decode(m.slice(p, p + n));
	};
	const latin1 = (p: number, n: number): string => {
		const m = m8();
		let s = "";
		if (n < 64) for (let i = 0; i < n; i++) s += String.fromCharCode(m[p + i]!);
		else for (let i = 0; i < n; i += 8192) s += String.fromCharCode.apply(null, m.subarray(p + i, p + Math.min(n, i + 8192)) as unknown as number[]);
		return s;
	};
	const cString = (p: number): string => {
		const m = m8();
		let e = p;
		while (m[e]) e++;
		return utf8(p, e - p);
	};
	/** A buffer or a view of one, as its bytes. */
	const bytes = (v: any): Uint8Array => {
		if (v instanceof Shared) return m8().subarray(v.pointer, v.pointer + v.byteLength);
		return ArrayBuffer.isView(v) ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : new Uint8Array(v);
	};
	/** Views of memory that C++ may free when they are gone, and what frees it. */
	const released = new FinalizationRegistry<number>((holder) => x.kw_release!(holder));
	const sharedOf = new WeakMap<object, Shared>();

	// -- Handles
	const locals: unknown[] = [undefined], globals: unknown[] = [undefined], freeGlobals: number[] = [];
	const WEAK = {};
	interface Weak { ref: WeakRef<object>; parameter: number; callback: number; index: number }
	const weak: (Weak | undefined)[] = [];
	const collected = new FinalizationRegistry<Weak>((w) => {
		if (weak[w.index] !== w) return;
		if (w.callback) enter(() => x.kw_weak!(w.callback, w.parameter));
	});
	let top = 1;
	const val = (h: number): any => {
		if (!(h & 1)) return locals[h >> 1];
		const v = globals[h >> 1];
		return v === WEAK ? weak[h >> 1]!.ref.deref() : v;
	};
	const push = (v: unknown): number => {
		locals[top] = v;
		return top++ << 1;
	};
	const close = (to: number): void => {
		while (top > to) locals[--top] = undefined;
	};

	// -- Exceptions: C++ sees an empty handle and goes on or returns; JavaScript gets it when it is back there.
	let thrown: { value: unknown } | undefined;
	const outside: (typeof thrown)[] = [];
	const attempt = (f: () => unknown): number => {
		const before = thrown;
		thrown = undefined;
		try {
			const h = push(f());
			thrown = before;
			return h;
		} catch (e) {
			if (e instanceof WebAssembly.RuntimeError) throw e;
			thrown = { value: e };
			return 0;
		}
	};
	/** As attempt(), for what answers with a Maybe<bool>. */
	const maybe = (f: () => unknown): number => {
		const before = thrown;
		thrown = undefined;
		try {
			const ok = f();
			thrown = before;
			return ok ? 1 : 0;
		} catch (e) {
			thrown = { value: e };
			return -1;
		}
	};
	/** Run the module when no JavaScript waits for its result. */
	const enter = (f: () => void): void => {
		f();
		const e = thrown;
		thrown = undefined;
		if (e) d.uncaught(e.value);
	};

	// -- Functions
	let infos = 0, depth = 0;
	/** The last error C++ made: its stack is to start at the function JavaScript called, not in the module. */
	let fresh: Error | undefined;
	const leave = <T>(v: T, f: Function): T => {
		if (fresh !== undefined && v === fresh) (Error as any).captureStackTrace?.(v, f);
		fresh = undefined;
		return v;
	};
	const MAX_DEPTH = 4096, INFO = 24;
	function invoke(t: Template, self: unknown, target: unknown, args: ArrayLike<unknown>): unknown {
		if (t.signature && !instanceOf(t.signature, self)) throw new TypeError("Illegal invocation");
		if (depth === MAX_DEPTH) throw new RangeError("Maximum call stack size exceeded");
		const scope = top, n = args.length;
		for (let i = 0; i < n; i++) locals[top++] = args[i];
		const info = infos + depth * INFO, at = info >> 2;
		const selfHandle = push(self), targetHandle = push(target), dataHandle = push(t.data);
		const m = m32();
		m[at] = scope << 1;
		m[at + 1] = n;
		m[at + 2] = selfHandle;
		m[at + 3] = targetHandle;
		m[at + 4] = dataHandle;
		m[at + 5] = push(undefined);
		depth++;
		try {
			x.kw_call!(t.callback, info);
		} finally {
			depth--;
		}
		const value = val(m32()[at + 5]!);
		close(scope);
		if (thrown) {
			const e = thrown;
			thrown = undefined;
			throw leave(e.value, t.made!);
		}
		return fresh ? leave(value, t.made!) : value;
	}
	const fieldsOf = (t: Template): number => t.instance.fields || (t.parent ? fieldsOf(t.parent) : 0);
	/** What V8 gives an object that a template made, before its callback runs. */
	function furnish(o: object, t: Template): void {
		const n = fieldsOf(t);
		new Fields(o, { template: t, pointers: new Uint32Array(n), values: new Array(n) });
		for (let p: Template | undefined = t; p; p = p.parent) if (p.instance.props.length) fill(o, p.instance);
	}
	function fill(o: object, t: ObjectTemplate): void {
		// (Also after the program has taken the iterator from arrays.)
		for (let i = 0; i < t.props.length; i++) {
			const p = t.props[i]!;
			if (p.length === 4) {
				const { 0: key, 1: getter, 2: attributes, 3: setter } = p;
				defineProperty(o, key, { get: getter && (functionOf(getter) as () => unknown), set: setter && (functionOf(setter) as () => void), enumerable: !(attributes & 2), configurable: !(attributes & 4) });
			} else {
				const { 0: key, 1: value, 2: attributes } = p;
				defineProperty(o, key, { value: value instanceof Template ? functionOf(value) : value instanceof ObjectTemplate ? instanceFrom(value) : value, writable: !(attributes & 1), enumerable: !(attributes & 2), configurable: !(attributes & 4) });
			}
		}
	}
	function functionOf(t: Template): Function {
		if (t.made) return t.made;
		let f: Function;
		if (t.constructs || t.parent) {
			f = function (this: any, ...args: unknown[]) {
				if (!new.target) return t.callback ? invoke(t, this, undefined, args) : undefined;
				furnish(this, t);
				if (t.callback) {
					const result = invoke(t, this, new.target, args);
					if (isObject(result)) return result;
				}
				return this;
			};
			if (t.parent) {
				const parent = functionOf(t.parent);
				Object.setPrototypeOf(f, parent);
				Object.setPrototypeOf(f.prototype, parent.prototype);
			}
			fill(f.prototype, t.proto);
		} else {
			f = { f(this: unknown, ...args: unknown[]) { return invoke(t, this, undefined, args); } }.f;
		}
		t.made = f;
		defineProperty(f, "name", { value: t.name ?? "", configurable: true });
		defineProperty(f, "length", { value: t.length, configurable: true });
		fill(f, t.statics);
		return f;
	}
	function instanceFrom(t: ObjectTemplate): object {
		if (t.of) {
			const o = Object.create(functionOf(t.of).prototype);
			furnish(o, t.of);
			return o;
		}
		const o = {};
		if (t.fields) new Fields(o, { template: undefined, pointers: new Uint32Array(t.fields), values: new Array(t.fields) });
		fill(o, t);
		return o;
	}
	function instanceOf(t: Template, v: unknown): boolean {
		for (let p = Fields.of(v)?.template; p; p = p.parent) if (p === t) return true;
		return false;
	}

	// -- async_hooks, whose state is lib/'s
	const hooks = d.internalBinding("async_wrap");
	const ids: Float64Array = hooks.async_id_fields, counts: Uint32Array = hooks.async_hook_fields;
	const { kAsyncIdCounter, kDefaultTriggerAsyncId } = hooks.constants;
	const asyncHooks = d.require("internal/async_hooks");
	const Frame = d.require("internal/async_context_frame");

	const timers = new Map<number, () => void>();
	let lastTimer = 0;

	const isConstructor = (f: Function): boolean => {
		try {
			return !!Reflect.construct(Object, [], f);
		} catch {
			return false;
		}
	};
	// The order of kw::Kind in v8.h.
	const KINDS: ((v: any) => boolean)[] = [
		(v) => v === undefined, (v) => v === null, (v) => v === true, (v) => v === false, (v) => typeof v === "boolean", (v) => typeof v === "string", (v) => typeof v === "symbol" && !isPrivate(v), (v) => typeof v === "number",
		(v) => isInt(v, -0x80000000, 0x7fffffff), (v) => isInt(v, 0, 0xffffffff), (v) => typeof v === "bigint", isObject, (v) => typeof v === "function", Array.isArray,
		(v) => v instanceof Shared || types.isArrayBuffer(v), types.isSharedArrayBuffer, ArrayBuffer.isView, (v) => typed(v) !== undefined,
		...["Uint8Array", "Uint32Array", "Int32Array", "Float64Array", "BigInt64Array", "BigUint64Array", "Int8Array", "Int16Array", "Uint16Array", "Float32Array"].map((name) => (v: any) => typed(v) === name),
		types.isDataView, types.isPromise, types.isMap, types.isSet, types.isDate, types.isRegExp, types.isNativeError, (v) => v instanceof External, isPrivate, (v) => typeof v === "string" || typeof v === "symbol", types.isProxy, types.isModuleNamespaceObject, (v) => v instanceof FastBuffer, isConstructor,
	];
	const [K_BOOLEAN, K_STRING, K_NUMBER, K_INT32, K_UINT32, K_OBJECT] = [4, 5, 7, 8, 9, 11];
	const { FastBuffer } = d.require("internal/buffer");
	const VIEWS: Record<number, any> = { 18: Uint8Array, 19: Uint32Array, 20: Int32Array, 21: Float64Array, 22: BigInt64Array, 23: BigUint64Array, 24: Int8Array, 25: Int16Array, 26: Uint16Array, 27: Float32Array, 28: DataView, 40: FastBuffer };
	// The order of kw::Make.
	const MAKE: (() => unknown)[] = [() => ({}), () => [], () => undefined, () => null, () => true, () => false, () => "", () => new Map(), () => new Set(), () => (Promise as any).withResolvers(), () => globalThis, () => null];
	const ERRORS = [Error, TypeError, RangeError, ReferenceError, SyntaxError];
	const handlesAt = (p: number, n: number): unknown[] => {
		const m = m32(), out = new Array(n);
		for (let i = 0; i < n; i++) out[i] = val(m[(p >> 2) + i]!);
		return out;
	};
	const attributesOf = (a: number) => ({ writable: !(a & 1), enumerable: !(a & 2), configurable: !(a & 4) });
	const slotsOf = (h: number): Slots | undefined => Fields.of(val(h));

	const v8: Record<string, (...a: any[]) => any> = {
		is: (h, kind) => +KINDS[kind]!(val(h)),
		make: (kind) => push(MAKE[kind]!()),
		number: push,
		assign: (to, v) => void (locals[to >> 1] = val(v)),
		assign_number: (to, v) => void (locals[to >> 1] = v),
		bigint: (v: bigint, unsigned) => push(unsigned ? BigInt.asUintN(64, v) : v),
		date: (t) => push(new Date(t)),
		utf8: (p, n) => push(utf8(p, n)),
		latin1: (p, n) => push(latin1(p, n)),
		utf16: (p, n) => {
			const codes = new Uint16Array(m8().slice(p, p + 2 * n).buffer);
			let s = "";
			for (let i = 0; i < n; i += 8192) s += String.fromCharCode.apply(null, codes.subarray(i, i + 8192) as unknown as number[]);
			return push(s);
		},
		symbol: (description, shared) => push(shared ? Symbol.for(val(description)) : Symbol(description ? val(description) : undefined)),
		well_known: (p, n) => push((Symbol as any)[utf8(p, n)] ?? Symbol.for(`nodejs.${utf8(p, n)}`)),
		private_symbol: (description) => {
			const s = privateSymbol(description ? val(description) : "");
			registry.add(s);
			return push(s);
		},
		external: (p) => push(new External(p)),
		external_value: (h) => val(h).pointer,
		to_number: (h) => Number(val(h)),
		to_bigint: (h, lossless) => {
			const v = BigInt.asIntN(64, val(h));
			if (lossless) m8()[lossless] = +(v === val(h));
			return v;
		},
		coerce: (h, kind) => attempt(() => {
			const v = val(h);
			switch (kind) {
				case K_STRING: return typeof v === "string" ? v : `${v}`;
				case K_NUMBER: return +v;
				case K_BOOLEAN: return !!v;
				case K_INT32: return v | 0;
				case K_UINT32: return v >>> 0;
				case K_OBJECT:
					if (v === undefined || v === null) throw new TypeError("Cannot convert undefined or null to object");
					return Object(v);
			}
		}),
		get: (o, k) => attempt(() => val(o)[val(k)]),
		get_index: (o, i) => attempt(() => val(o)[i >>> 0]),
		set: (o, k, v) => maybe(() => (Reflect.set(val(o), val(k), val(v)), true)),
		set_index: (o, i, v) => maybe(() => ((val(o)[i >>> 0] = val(v)), true)),
		has: (o, k, own) => maybe(() => (own ? (registry.has(val(k)) ? val(o)[val(k)] !== undefined : Object.hasOwn(val(o), val(k))) : val(k) in val(o))),
		remove: (o, k) => maybe(() => Reflect.deleteProperty(val(o), val(k))),
		define: (o, k, v, a) => maybe(() => registry.has(val(k)) ? ((val(o)[val(k)] = val(v)), true) : defineProperty(val(o), val(k), { value: val(v), ...attributesOf(a) })),
		define_accessor: (o, k, get, set, a) => void defineProperty(val(o), val(k), { get: get ? val(get) : undefined, set: set ? val(set) : undefined, enumerable: !(a & 2), configurable: !(a & 4) }),
		own_names: (o) => attempt(() => Object.keys(val(o))),
		set_proto: (o, p) => maybe(() => Reflect.setPrototypeOf(val(o), val(p))),
		class_name: (o) => push(String(val(o)?.constructor?.name ?? "Object")),
		equals: (a, b, how) => +(how === 0 ? val(a) === val(b) : how === 1 ? Object.is(val(a), val(b)) : val(a) == val(b)), // eslint-disable-line eqeqeq
		array_length: (h) => val(h).length,
		array_of: (p, n) => push(handlesAt(p, n)),
		object_of: (proto, names, values, n) => {
			const o = Object.create(val(proto)), k = handlesAt(names, n), v = handlesAt(values, n);
			for (let i = 0; i < n; i++) o[k[i] as string] = v[i];
			return push(o);
		},
		call: (f, self, n, argv) => {
			const args = handlesAt(argv, n), fn = val(f), receiver = val(self);
			return attempt(() => apply(fn, receiver, args));
		},
		construct: (f, n, argv) => {
			const args = handlesAt(argv, n);
			return attempt(() => construct(val(f), args));
		},
		function: (callback, data, name, length) => {
			const t = new Template(callback, data ? val(data) : undefined, length, undefined);
			if (name) t.name = val(name);
			return push(functionOf(t));
		},
		template_new: (callback, data, length, signature) => push(new Template(callback, data ? val(data) : undefined, length, signature ? val(signature) : undefined)),
		template_object: () => push(new ObjectTemplate()),
		template_set: (t, k, v, a) => void own(val(t)).props.push([val(k), val(v), a]),
		template_accessor: (t, k, get, set, a) => void own(val(t)).props.push([val(k), get ? val(get) : undefined, a, set ? val(set) : undefined]),
		template_part: (t, which) => {
			val(t).constructs = true;
			return push(which ? val(t).instance : val(t).proto);
		},
		template_inherit: (t, parent) => void (val(t).parent = val(parent)),
		template_name: (t, name) => void (val(t).name = val(name)),
		template_fields: (t, n) => void (val(t).fields = n),
		template_function: (t) => push(functionOf(val(t))),
		template_instance: (t) => push(instanceFrom(val(t))),
		template_has_instance: (t, v) => +instanceOf(val(t), val(v)),
		fields_count: (o) => slotsOf(o)?.values.length ?? 0,
		field_get: (o, i) => push(slotsOf(o)?.values[i]),
		field_set: (o, i, v) => void (slotsOf(o)!.values[i] = val(v)),
		field_pointer: (o, i) => slotsOf(o)?.pointers[i] ?? 0,
		field_set_pointer: (o, i, p) => void (slotsOf(o)!.pointers[i] = p),
		string_length: (h) => val(h).length,
		string_one_byte: (h) => {
			const s: string = val(h);
			if (s.length > 64) return +/^[\0-\xff]*$/.test(s);
			for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 255) return 0;
			return 1;
		},
		string_utf8_length: (h) => {
			const s: string = val(h);
			let n = s.length;
			for (let i = 0; i < s.length; i++) {
				const c = s.charCodeAt(i);
				if (c < 0x80) continue;
				if (c < 0x800) n += 1;
				else if (c >= 0xd800 && c < 0xdc00 && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) n += 2, i++;
				else n += 2;
			}
			return n;
		},
		string_write: (h, to, start, length, width) => {
			const s: string = val(h), n = Math.min(s.length - start, length < 0 ? Infinity : length);
			const m = m8();
			if (width === 1) for (let i = 0; i < n; i++) m[to + i] = s.charCodeAt(start + i);
			else for (let i = 0; i < n; i++) {
				const c = s.charCodeAt(start + i);
				m[to + 2 * i] = c;
				m[to + 2 * i + 1] = c >> 8;
			}
			return n;
		},
		string_write_utf8: (h, to, capacity, read) => {
			const s: string = val(h), m = m8(), n = s.length;
			let i = 0;
			if (n < 64 && n <= capacity) for (let c; i < n && (c = s.charCodeAt(i)) < 128; i++) m[to + i] = c;
			if (i < n) {
				// (The engine writes to no shared memory.)
				const room = new Uint8Array(Math.min(capacity, 3 * n)), r = encoder.encodeInto(s, room);
				m.set(room.subarray(0, r.written), to);
				if (read) m32()[read >> 2] = r.read;
				return r.written;
			}
			if (read) m32()[read >> 2] = n;
			return n;
		},
		buffer_new: (n) => push(new ArrayBuffer(n)),
		buffer_copy_out: (p, n) => push(m8().slice(p, p + n).buffer),
		buffer_shared: (p, n, holder) => {
			const s = new Shared(p, n);
			if (holder) released.register(s, holder);
			return push(s);
		},
		buffer_length: (h) => val(h).byteLength,
		buffer_read: (h, offset, to, n) => {
			const from = bytes(val(h));
			m8().set(offset || n < from.length ? from.subarray(offset, offset + n) : from, to);
		},
		buffer_write: (h, offset, from, n) => bytes(val(h)).set(m8().subarray(from, from + n), offset),
		buffer_detach: (h) => void (val(h) as any).transfer?.(),
		buffer_detached: (h) => +!!(val(h) as any).detached,
		view_new: (h, offset, length, kind) => {
			const b = val(h), View = VIEWS[kind]!;
			if (!(b instanceof Shared)) return push(new View(b, offset, length));
			const view = new View(memory.buffer, b.pointer + offset, length);
			sharedOf.set(view, b);
			return push(view);
		},
		view_buffer: (h) => push(sharedOf.get(val(h)) ?? val(h).buffer),
		view_offset: (h) => val(h).byteOffset - (sharedOf.get(val(h))?.pointer ?? 0),
		global_new: (h) => {
			const i = freeGlobals.pop() ?? globals.length;
			globals[i] = val(h);
			return (i << 1) | 1;
		},
		global_free: (g) => {
			const i = g >> 1;
			unweaken(i);
			globals[i] = undefined;
			freeGlobals.push(i);
		},
		global_weak: (g, parameter, callback) => {
			const i = g >> 1, o = val(g);
			if (typeof o !== "object" && typeof o !== "function") return; // (none, or gone already)
			unweaken(i);
			const w: Weak = { ref: new WeakRef(o), parameter, callback, index: i };
			weak[i] = w;
			globals[i] = WEAK;
			collected.register(o, w, w);
		},
		global_strong: (g) => {
			const i = g >> 1, w = weak[i];
			if (!w) return 0;
			globals[i] = w.ref.deref();
			unweaken(i);
			return w.parameter;
		},
		global_is_weak: (g) => +(globals[g >> 1] === WEAK),
		local: (h) => {
			const v = val(h);
			return v === undefined && h & 1 && globals[h >> 1] === WEAK ? 0 : push(v);
		},
		scope_open: () => top,
		scope_close: close,
		slot_new: () => push(undefined),
		slot_set: (slot, h) => void (locals[slot >> 1] = val(h)),
		throw_value: (h) => void (thrown = { value: val(h) }),
		caught: () => (thrown ? push(thrown.value) : 0),
		clear_caught: () => void (thrown = undefined),
		// What was thrown before a TryCatch is not the one's to catch: it is there again afterwards.
		try_begin: () => {
			outside.push(thrown);
			thrown = undefined;
		},
		try_end: (rethrown) => {
			const before = outside.pop();
			if (!rethrown || !thrown) thrown = before;
		},
		uncaught: (h) => {
			const e = val(h);
			d.uncaught(e);
		},
		make_error: (kind, message) => push((fresh = new ERRORS[kind]!(val(message)))),
		resolver_settle: (r, v, ok) => (ok ? val(r).resolve(val(v)) : val(r).reject(val(v))),
		resolver_promise: (r) => push(val(r).promise),
		json: (h) => attempt(() => JSON.stringify(val(h))),
		regexp: (pattern, flags) => attempt(() => new RegExp(val(pattern), [..."gimyusdv"].filter((c, i) => c !== "v" && flags & [1, 2, 4, 8, 16, 32, 128][i]!).join("") + (flags & 256 ? "v" : ""))),
		regexp_exec: (r, s) => attempt(() => val(r).exec(val(s))),
		map_set: (map, k, v) => void val(map).set(val(k), val(v)),
		set_add: (h, v) => void val(h).add(val(v)),
		map_size: (map) => val(map).size,
		map_array: (map) => push([...val(map)].flat()),
		microtasks: () => {},
		serializer_write: (s, v) => +(maybe(() => val(s).writeValue(val(v)) !== false) > 0),
		serializer_read: (s) => attempt(() => val(s).readValue()),

		// env.h
		hook_field: (i) => counts[i]!,
		hook_id: (i) => ids[i]!,
		hook_function: () => 0,
		hook_new_id: () => (ids[kAsyncIdCounter] = ids[kAsyncIdCounter]! + 1),
		hook_push: (id, trigger, resource) => asyncHooks.pushAsyncContext(id, trigger, resource ? val(resource) : undefined),
		hook_pop(id) {
			// The trampoline (lib/internal/async_hooks.js) has taken its resource from the list itself.
			const { execution_async_resources: resources, async_hook_fields: fields, constants } = hooks;
			if (resources.length < fields[constants.kStackLength]) resources.length = fields[constants.kStackLength];
			return +asyncHooks.popAsyncContext(id);
		},
		hook_frame: (set) => {
			if (!set) return push(Frame.current());
			Frame.set(val(set));
			return 0;
		},
		set_default_trigger: (id) => {
			const old = ids[kDefaultTriggerAsyncId]!;
			ids[kDefaultTriggerAsyncId] = id;
			return old;
		},
		later: (work, ref) => d.later(() => enter(() => x.kw_work!(work)), !!ref),
		timer_start: (handle, after, repeat) => {
			timers.set(++lastTimer, d.timer(() => enter(() => x.kw_timer!(handle)), after, repeat));
			return lastTimer;
		},
		timer_stop: (timer) => {
			timers.get(timer)!();
			timers.delete(timer);
		},
		realm_value: (p, n) => {
			const v = d.value(utf8(p, n));
			return v === undefined ? 0 : push(v);
		},
		node_symbol: (p, n, isPrivateOne) => {
			const s = isPrivateOne ? d.internalBinding("util").privateSymbols[utf8(p, n)] : d.internalBinding("symbols")[utf8(p, n)];
			if (isPrivateOne) registry.add(s);
			return push(s);
		},
		node_value: () => push({ DOMException: globalThis.DOMException }),
		perf_observed: (type) => +(d.internalBinding("performance").observerCounts[type] > 0),
		perf_entry: (name, type, start, duration, details) => d.internalBinding("performance").notifyNative(val(name), type, start, duration, val(details)),
		emit_warning: (p, n, type, code) => d.emitWarning(utf8(p, n), type ? cString(type) : undefined, code ? cString(code) : undefined),
		aborted: (p, n) => d.aborted(utf8(p, n)),
	};
	const own = (t: Template | ObjectTemplate): ObjectTemplate => (t instanceof Template ? t.statics : t);
	function unweaken(i: number): void {
		const w = weak[i];
		if (!w) return;
		collected.unregister(w);
		weak[i] = undefined;
	}

	// -- What the C library asks. There are no files: OpenSSL's are read by tlsbinding.ts.
	const EBADF = 8, ENOSYS = 52;
	const wasi: Record<string, (...a: any[]) => number> = {
		environ_sizes_get: (count, size) => ((m32()[count >> 2] = m32()[size >> 2] = 0), 0),
		environ_get: () => 0,
		clock_time_get: (id: number, _precision: bigint, to: number) => {
			const ms = (id ? 0 : clock.timeOrigin) + clock.now();
			new DataView(memory.buffer).setBigUint64(to, BigInt(Math.round(ms * 1000)) * 1000n, true);
			return 0;
		},
		fd_write: (fd: number, iovs: number, n: number, written: number) => {
			if (fd !== 1 && fd !== 2) return EBADF;
			let all = 0, text = "";
			for (let i = 0; i < n; i++) {
				const p = m32()[(iovs >> 2) + 2 * i]!, length = m32()[(iovs >> 2) + 2 * i + 1]!;
				text += utf8(p, length);
				all += length;
			}
			d.stderr(text);
			m32()[written >> 2] = all;
			return 0;
		},
		fd_fdstat_get: (fd: number, to: number) => {
			if (fd > 2) return EBADF;
			m8().fill(0, to, to + 24);
			m8()[to] = 2; // a character device
			m8().fill(255, to + 8, to + 24);
			return 0;
		},
		fd_prestat_get: () => EBADF,
		random_get: (p: number, n: number) => {
			for (let i = 0; i < n; i += 65536) m8().set(webCrypto.getRandomValues(new Uint8Array(Math.min(65536, n - i))), p + i);
			return 0;
		},
		proc_exit: (code: number) => d.aborted(`exit ${code}`),
	};
	const none = (known: Record<string, Function>, module: string) => new Proxy(known, {
		get: (t, k) => t[k as string] ?? (module === "v8" ? () => d.aborted(`nodecompat: ${String(k)} is not implemented`) : () => ENOSYS),
	});
	const instance = new WebAssembly.Instance(d.module, { env: { memory }, v8: none(v8, "v8") as any, wasi_snapshot_preview1: none(wasi, "wasi") as any });
	const x = instance.exports as Record<string, (...a: any[]) => any>;
	infos = 0;
	x._initialize!();
	infos = x.kw_malloc!(INFO * MAX_DEPTH);

	const made = new Map<string, object>();
	const binding = (name: string): object => {
		let b = made.get(name);
		if (b) return b;
		// The others make their requests from its templates.
		if (name !== "stream_wrap") binding("stream_wrap");
		const scope = top;
		const t = new ObjectTemplate();
		// As internal_binding_template: a binding is an object C++ can hang its data on.
		t.fields = 2;
		if (x[`isolate_${name}`]) enter(() => x[`isolate_${name}`]!(push(t)));
		b = instanceFrom(t);
		made.set(name, b);
		enter(() => x[`context_${name}`]!(push(b)));
		close(scope);
		return b;
	};
	const OPTIONS = ["openssl-ca", "legacy-provider", "system-ca", "insecure-http-parser"];
	const typeOf = (o: object): string | undefined => {
		const slots = Fields.of(o);
		if (!slots?.pointers.some((p) => p)) return undefined;
		for (let t = slots.template; t; t = t.parent) if (t.name) return t.name;
		return "Object";
	};
	return { binding, typeOf, option: (which, on) => x.kw_option!(OPTIONS.indexOf(which), +on) };
}
