// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The on-disk cache of compiled modules (NODE_COMPILE_CACHE, and
// enableCompileCache() of node:module): what src/compile_cache.cc does, in
// the guest's files. The platform's own would keep it in the host's.
//
// The files are as Node's: five numbers (a magic one, the length of the code
// and of what is cached, the checksums of both), then V8's code cache or the
// JavaScript made of TypeScript.

import type { NodeLib } from "./nodelib.ts";
import { Args, ERRNO, OP, WRITE_CHUNK } from "./protocol.ts";
import type { Answer } from "./guestfs.ts";

export interface CompileCacheDeps {
	lib: NodeLib;
	path: typeof import("node:path").posix;
	process: any;
	/** The processor the engine compiles for, which is not the guest's. */
	arch: string;
	sync(op: number, args: Uint8Array): Answer;
	many(requests: [number, Uint8Array][]): Answer[];
	stderr(text: string): void;
	/** What import() and import.meta do in a module of the loader's (lib/internal/modules/esm/utils.js). */
	esm(): { registerModule(wrap: unknown, registry: object): void; loader(): any };
}

interface Entry {
	type: number;
	/** A path, or a URL for an ES module. */
	name: string;
	key: number;
	code: Uint8Array;
	/** What there is for it, in the file or made just now. */
	data?: Uint8Array;
	/** It is as in the file. */
	stored: boolean;
}

const MAGIC = 0x8adfdbb2;
const FAILED = 0, ENABLED = 1, ALREADY_ENABLED = 2, DISABLED = 3;
const TYPES = ["CommonJS", "ESM", "StrippedTypeScript", "TransformedTypeScript", "TransformedTypeScriptWithSourceMaps"];
/** open(2) of the guest: O_WRONLY with O_CREAT | O_EXCL, or with O_APPEND. */
const CREATE = 0o301, APPEND = 0o2001;

export function createCompileCache(d: CompileCacheDeps) {
	const { lib, path, process } = d;
	// Not before there is a cache: few programs need zlib, and one may change what it is made of.
	const crc32 = (data: string | Uint8Array, value?: number): number => (lib.require("zlib") as any).crc32(data, value);
	const enc = new TextEncoder(), dec = new TextDecoder();
	const log = String(process.env.NODE_DEBUG_NATIVE ?? "").split(",").includes("COMPILE_CACHE") ? (text: string) => d.stderr(`[compile cache] ${text}`) : () => {};
	const reason = (errno: number): string => ERRNO[errno]?.[1] ?? `error ${errno}`;
	const str = (s: string) => new Args().str(s).done();
	/** The directory for this version of Node and this user; undefined: there is no cache. */
	let dir: string | undefined;
	let portable = false;
	const entries = new Map<string, Entry>();

	function enable(given: string, relative = false): [status: number, message?: string, directory?: string] {
		if (process.env.NODE_DISABLE_COMPILE_CACHE) {
			log("Disabled by NODE_DISABLE_COMPILE_CACHE.\n");
			return [DISABLED, "Disabled by NODE_DISABLE_COMPILE_CACHE"];
		}
		if (dir !== undefined) return [ALREADY_ENABLED, undefined, dir];
		const base = path.resolve(process.cwd(), given);
		if (relative) log("using relative path\n");
		// What one engine has compiled is of no use to another.
		const tag = crc32(d.arch, (lib.require("v8") as typeof import("node:v8")).cachedDataVersionTag()).toString(16);
		const name = `${process.version}-${process.arch}-${tag}${relative ? "" : `-${process.getuid()}`}`;
		const full = path.join(base, name);
		log(`resolved path ${given} + ${name} -> ${full}\n`);
		for (const [scope, what] of [["fs.write", "write"], ["fs.read", "read"]] as const) {
			if (!process.permission || process.permission.has(scope, full)) continue;
			const message = `Skipping compile cache because ${what} permission for ${base} is not granted`;
			log(`${message}\n`);
			return [FAILED, message];
		}
		const errno = makeDirectory(full);
		log(`creating cache directory ${full}...${errno ? reason(errno) : "success"}\n`);
		if (errno) {
			const message = `Cannot create cache directory: ${reason(errno)}`;
			log(`${message}\n`);
			return [FAILED, message];
		}
		dir = full;
		portable = relative;
		return [ENABLED, undefined, base];
	}
	function makeDirectory(p: string): number {
		const make = () => d.sync(OP.MKDIR, new Args().str(p).u32(0o777).done()).errno;
		let errno = make();
		if (ERRNO[errno]?.[0] === "ENOENT" && path.dirname(p) !== p) errno = makeDirectory(path.dirname(p)) || make();
		return ERRNO[errno]?.[0] === "EEXIST" ? 0 : errno;
	}
	const fileOf = (key: number) => `${dir}/${key.toString(16).padStart(8, "0")}`;

	/** The entry for a source, with what its file has. */
	function entryOf(source: string, name: string, type: number): Entry {
		const code = enc.encode(source);
		let place = name;
		if (portable) {
			place = path.relative(dir!, name.startsWith("file://") ? (lib.require("url") as typeof import("node:url")).fileURLToPath(name) : name);
			log(`using relative path ${place} from ${dir}\n`);
		}
		const id = `${type}:${place}`, known = entries.get(id);
		if (known && dec.decode(known.code) === source) return known;
		const entry: Entry = { type, name, key: crc32(place, crc32(Uint8Array.of(type))), code, stored: false };
		entries.set(id, entry);
		const a = d.sync(OP.READFILE, str(fileOf(entry.key)));
		const said = `reading cache from ${fileOf(entry.key)} for ${TYPES[type]} ${name}...`;
		if (a.errno) {
			log(`${said} ${reason(a.errno)}\n`);
			return entry;
		}
		const view = new DataView(a.data.buffer, a.data.byteOffset, a.data.length);
		const header = a.data.length < 20 ? [0, 0, 0, 0, 0] : [0, 4, 8, 12, 16].map((at) => view.getUint32(at, true));
		// A buffer of its own: V8 wants it aligned.
		const data = a.data.slice(20);
		const wanted = [["magic number", MAGIC, header[0]], ["code size", code.length, header[1]], ["code hash", crc32(code), header[3]],
			["cache size", header[2], data.length], ["cache hash", crc32(data), header[4]]] as const;
		const wrong = wanted.find(([, expected, actual]) => expected !== actual);
		if (wrong) log(`${said}[${header.join(" ")}]...${wrong[0]} mismatch: expected ${wrong[1]}, actual ${wrong[2]}\n`);
		else {
			log(`${said}[${header.join(" ")}]... success, size=${data.length}\n`);
			entry.data = data;
			entry.stored = true;
		}
		return entry;
	}
	/** The engine has compiled it: with what was cached, or without. */
	function compiled(e: Entry, accepted: boolean, make: () => Uint8Array | undefined): void {
		const what = `V8 code cache for ${TYPES[e.type]} ${e.name} was`;
		if (accepted) return log(`${what} accepted, keeping the in-memory entry\n`);
		log(`${what} ${e.data ? "rejected, updating" : "not initialized, initializing"} the in-memory entry\n`);
		e.data = make();
		e.stored = false;
	}

	/** Write what is new. */
	function persist(): void {
		if (dir === undefined) return;
		const files: { e: Entry; tmp: string; numbers: Uint32Array; bytes: Uint8Array; errno: number }[] = [];
		for (const e of entries.values()) {
			if (!e.data || e.stored) {
				log(`skip persisting ${TYPES[e.type]} ${e.name} because ${e.data ? "cache was the same" : "the cache was not initialized"}\n`);
				continue;
			}
			// Others may read it, or write it, at the same time.
			const tmp = `${fileOf(e.key)}.${Math.random().toString(36).slice(2, 8).padEnd(6, "0")}`;
			log(`Creating temporary file for cache of ${e.name} (${TYPES[e.type]})... -> ${tmp}\n`);
			const numbers = Uint32Array.of(MAGIC, e.code.length, e.data.length, crc32(e.code), crc32(e.data));
			files.push({ e, tmp, numbers, bytes: new Args().bytes(new Uint8Array(numbers.buffer)).bytes(e.data).done(), errno: 0 });
		}
		// All of them with one wait, and another for what is longer than a request.
		for (let at = 0; ; at += WRITE_CHUNK) {
			const now = files.filter((f) => !f.errno && at < f.bytes.length);
			if (!now.length) break;
			const all = d.many(now.map(({ tmp, bytes }) => [OP.WRITEFILE, new Args().str(tmp).u32(at ? APPEND : CREATE).u32(0o600).bytes(bytes.subarray(at, at + WRITE_CHUNK)).done()]));
			now.forEach((f, i) => (f.errno = all[i]!.errno));
		}
		const good = files.filter(({ e, tmp, numbers, errno }) => {
			log(`writing cache for ${TYPES[e.type]} ${e.name} to temporary file ${tmp} [${numbers.join(" ")}]...${errno ? reason(errno) : "success"}\n`);
			return !errno;
		});
		const renamed = good.length ? d.many(good.map(({ e, tmp }) => [OP.RENAME, new Args().str(tmp).str(fileOf(e.key)).done()])) : [];
		good.forEach(({ e, tmp }, i) => {
			const { errno } = renamed[i]!;
			log(`Renaming ${tmp} to ${fileOf(e.key)}...${errno ? reason(errno) : "success"}\n`);
			e.stored = !errno;
		});
		entries.clear();
		log("Clear deserialized cache.\n");
	}

	const { compileCacheStatus, cachedCodeTypes } = lib.internalBinding("modules") as Record<string, unknown>;
	const modules = {
		compileCacheStatus, cachedCodeTypes,
		enableCompileCache: enable,
		getCompileCacheDir: () => dir,
		flushCompileCache(_keepDeserialized?: boolean): void {
			log("module.flushCompileCache() requested.\n");
			persist();
			log("module.flushCompileCache() finished.\n");
		},
		getCompileCacheEntry(source: string, name: string, type: number): { external: Entry; transpiled?: string } | undefined {
			if (dir === undefined) return undefined;
			const entry = entryOf(source, name, type);
			if (!entry.data) {
				log(`no transpile cache for ${TYPES[type]} ${name}\n`);
				return { external: entry };
			}
			log(`retrieving transpile cache for ${TYPES[type]} ${name}...success\n`);
			return { external: entry, transpiled: dec.decode(entry.data) };
		},
		saveCompileCacheEntry(entry: Entry, transpiled: string): void {
			log(`saving transpilation cache for ${TYPES[entry.type]} ${entry.name}\n`);
			entry.data = enc.encode(transpiled);
			entry.stored = false;
		},
	};

	/** contextify, whose function for the CommonJS loader uses the cache in Node. */
	const native = lib.internalBinding("contextify") as any;
	const { vm_dynamic_import_default_internal, source_text_module_default_hdo } = lib.internalBinding("symbols") as Record<string, symbol>;
	const PARAMS = ["exports", "require", "module", "__filename", "__dirname"];
	const contextify = {
		...native,
		compileFunctionForCJSLoader(source: string, name: string, isSea: boolean, detect: boolean) {
			if (dir === undefined) return native.compileFunctionForCJSLoader(source, name, isSea, detect);
			const entry = entryOf(source, name, 0);
			let r: any;
			try {
				r = native.compileFunction(source, name, 0, 0, entry.data, !entry.data, undefined, [], PARAMS, vm_dynamic_import_default_internal);
			} catch {
				// It is no CommonJS: this one tells what it is, or what is wrong.
				return native.compileFunctionForCJSLoader(source, name, isSea, detect);
			}
			const { cachedDataRejected: rejected = false } = r;
			if (rejected) r = native.compileFunction(source, name, 0, 0, undefined, true, undefined, [], PARAMS, vm_dynamic_import_default_internal);
			compiled(entry, !!entry.data && !rejected, () => r.cachedData);
			return { canParseAsESM: false, cachedDataRejected: rejected, sourceMapURL: r.sourceMapURL, sourceURL: r.sourceURL, function: r.function };
		},
	};

	/** module_wrap, whose modules use it. */
	const theirs = lib.internalBinding("module_wrap") as any;
	const Native = theirs.ModuleWrap;
	const ModuleWrap: any = function (...a: any[]) {
		// A module of the loader's, not one of node:vm's.
		if (dir === undefined || a[5] !== source_text_module_default_hdo) return Reflect.construct(Native, a, new.target === ModuleWrap ? Native : new.target);
		const [url, , source] = a, entry = entryOf(source, url, 1);
		let wrap: any;
		if (entry.data) {
			try {
				wrap = new Native(url, undefined, source, 0, 0, entry.data);
				const { registerModule, loader } = d.esm();
				registerModule(wrap, {
					initializeImportMeta: (meta: object, w: any) => loader().importMetaInitialize(meta, { url: w.url, isMain: w.isMain }),
					importModuleDynamically: (specifier: string, w: any, attributes: object, phase: number) => loader().import(specifier, w.url, attributes, phase),
				});
			} catch { /* V8 does not take it */ }
		}
		const accepted = !!wrap;
		wrap ??= new Native(...a);
		compiled(entry, accepted, () => wrap.createCachedData());
		return wrap;
	};
	ModuleWrap.prototype = Native.prototype;
	Object.setPrototypeOf(ModuleWrap, Native);

	if (process.env.NODE_COMPILE_CACHE) enable(process.env.NODE_COMPILE_CACHE, process.env.NODE_COMPILE_CACHE_PORTABLE === "1");
	return { modules, contextify, module_wrap: { ...theirs, ModuleWrap }, persist };
}
