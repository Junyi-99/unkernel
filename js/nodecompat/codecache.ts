// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// V8's code caches (`cachedData` of node:vm), for disarm.ts. V8 takes what is
// in one for its own work: nothing checks it, and bytecode that somebody made
// up reads and writes the memory of the host's process. So the engine only gets
// one that it has made itself, in this thread, from the same source. Any other
// is as one of another version of Node: rejected, and the source compiled.
//
// That goes for a cache from a file or from another thread too, which nobody
// can tell from a forged one here: a signature would need a key, and a program
// can read what the process has freed (Buffer.allocUnsafe()).

/** Which of the functions that take the same arguments but do not make the same. */
type Kind = "script" | "function" | "module";

export interface CodeCacheDeps {
	internalBinding(name: string): any;
	/** Node's own, which a program cannot change. */
	primordials: any;
	/** Of the platform's lib/. */
	require(id: string): any;
	/** Replace for good. */
	put(on: any, key: string, value: unknown): void;
}

export function guardCodeCache({ internalBinding, primordials, require, put }: CodeCacheDeps): void {
	const {
		SafeMap, SafeWeakMap, ArrayBufferIsView, TypedArrayPrototypeSet, TypedArrayPrototypeGetLength, TypedArrayPrototypeGetSymbolToStringTag, TypedArrayPrototypeGetBuffer,
		TypedArrayPrototypeGetByteOffset, TypedArrayPrototypeGetByteLength, DataViewPrototypeGetBuffer, DataViewPrototypeGetByteOffset, DataViewPrototypeGetByteLength,
		ReflectApply: apply, ReflectConstruct: construct,
	} = primordials;
	const Bytes = Uint8Array, Memory = ArrayBuffer;
	const { oneShotDigest } = internalBinding("crypto");
	const { hex } = require("internal/util").encodingsMap;
	const contextify = internalBinding("contextify"), wraps = internalBinding("module_wrap");

	/** By digest: what V8 has made here, and of what. */
	const made = new SafeMap() as Map<string, { kind: Kind; source: unknown; params: string }>;
	/** The sources of what can still make one (createCachedData()). */
	const sources = new SafeWeakMap() as WeakMap<object, string>;
	const NOT_ONE = new Bytes(64);

	/** A copy, which nobody can change after it was looked at. */
	function copy(view: ArrayBufferView): Uint8Array {
		const typed = TypedArrayPrototypeGetSymbolToStringTag(view) !== undefined;
		const all = typed ? new Bytes(TypedArrayPrototypeGetBuffer(view), TypedArrayPrototypeGetByteOffset(view), TypedArrayPrototypeGetByteLength(view))
			: new Bytes(DataViewPrototypeGetBuffer(view), DataViewPrototypeGetByteOffset(view), DataViewPrototypeGetByteLength(view));
		// (A buffer of its own: V8 wants it aligned.)
		const own = new Bytes(new Memory(TypedArrayPrototypeGetLength(all)));
		TypedArrayPrototypeSet(own, all);
		return own;
	}
	const digest = (bytes: Uint8Array): string => oneShotDigest("sha256", -1, { __proto__: null }, bytes, "hex", hex, undefined);
	/** An array that stays as it was looked at, too. */
	const settled = (list: any): any => {
		if (typeof list !== "object" || !list) return list;
		const all: unknown[] = [];
		for (let i = 0; i < list.length; i++) Object.defineProperty(all, i, { value: list[i], writable: true, enumerable: true, configurable: true });
		return all;
	};

	/** What V8 has made: it may have it back. */
	function note<T>(data: T, kind: Kind, source: unknown, params = ""): T {
		if (ArrayBufferIsView(data)) made.set(digest(copy(data as ArrayBufferView)), { kind, source, params });
		return data;
	}
	/** What V8 gets for what the program gives. */
	function checked(data: unknown, kind: Kind, source: unknown, params = ""): unknown {
		if (!ArrayBufferIsView(data)) return data;
		const own = copy(data as ArrayBufferView), from = made.get(digest(own));
		return from && from.kind === kind && from.source === source && from.params === params ? own : NOT_ONE;
	}

	/** What stands in the place of a native class, `sourceAt` and `dataAt` being arguments of it. */
	function guarded(Native: any, kind: Kind, name: string, sourceAt: number, dataAt: number): any {
		const { createCachedData } = Native.prototype;
		const Guarded = { [name]: function (this: unknown, ...args: any[]) {
			const source = args[sourceAt];
			if (typeof source === "string") args[dataAt] = checked(args[dataAt], kind, source);
			const it = construct(Native, args, new.target === undefined || new.target === Guarded ? Native : new.target);
			if (typeof source === "string") {
				sources.set(it, source);
				if (it.cachedData) note(it.cachedData, kind, source);
			}
			return it;
		} }[name] as any;
		put(Native.prototype, "createCachedData", { createCachedData(this: object) {
			return note(apply(createCachedData, this, []), kind, sources.get(this));
		} }.createCachedData);
		Object.defineProperty(Guarded, "prototype", { value: Native.prototype, writable: false });
		put(Native.prototype, "constructor", Guarded);
		return Guarded;
	}
	const ContextifyScript = guarded(contextify.ContextifyScript, "script", "ContextifyScript", 0, 4);
	put(contextify, "ContextifyScript", ContextifyScript);
	put(wraps, "ModuleWrap", guarded(wraps.ModuleWrap, "module", "ModuleWrap", 2, 5));

	const native = contextify.compileFunction;
	const compileFunction = function compileFunction(...args: any[]) {
		// (code, filename, line, column, cachedData, produceCachedData, context, extensions, params, ...)
		const source = args[0], extensions = (args[7] = settled(args[7])), names = (args[8] = settled(args[8]));
		let params = "";
		if (names) for (let i = 0; i < names.length; i++) params += `${names[i]},`;
		// (With extensions its code depends on them.)
		const alone = !extensions?.length;
		args[4] = checked(args[4], "function", alone ? source : undefined, params);
		const result = apply(native, contextify, args);
		if (alone && result?.cachedData) note(result.cachedData, "function", source, params);
		return result;
	};
	put(contextify, "compileFunction", compileFunction);

	// What lib/ took from the bindings while Node started. The program has modules of its own of these (nodeloader.ts); the
	// platform's take no cache at all.
	const vm = require("vm"), own = require("internal/vm"), modules = require("internal/vm/module");
	const without = (options: any) => (options && typeof options === "object" ? { ...options, cachedData: undefined } : options);
	Object.setPrototypeOf(vm.Script, ContextifyScript);
	const { compileFunction: ofVm } = vm, { internalCompileFunction, makeContextifyScript } = own, { SourceTextModule } = modules;
	put(vm, "compileFunction", (code: unknown, params: unknown, options: unknown) => ofVm(code, params, without(options)));
	put(own, "internalCompileFunction", (...args: any[]) => {
		args[4] = undefined;
		return apply(internalCompileFunction, undefined, args);
	});
	put(own, "makeContextifyScript", (...args: any[]) => {
		args[4] = undefined;
		return apply(makeContextifyScript, undefined, args);
	});
	const Module = function SourceTextModule_(this: unknown, source: unknown, options: unknown) {
		return construct(SourceTextModule, [source, without(options)], new.target === undefined || new.target === Module ? SourceTextModule : new.target);
	} as any;
	Object.defineProperty(Module, "name", { value: "SourceTextModule" });
	Object.defineProperty(Module, "prototype", { value: SourceTextModule.prototype, writable: false });
	Object.setPrototypeOf(Module, Object.getPrototypeOf(SourceTextModule));
	put(SourceTextModule.prototype, "constructor", Module);
	put(modules, "SourceTextModule", Module);
}
