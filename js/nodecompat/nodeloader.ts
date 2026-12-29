// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Node's own module loaders, CommonJS and ES (lib/internal/modules), with
// what starts a program in Node (lib/internal/main), on the guest's files:
// the platform gives the sources of the Node it runs, and here they are
// compiled once more. What they need of C++ is the platform's where it only
// concerns the engine (module_wrap, contextify, cjs_lexer) and modbinding.ts
// where it reaches files. A platform without that C++ has the loader in
// runtime.ts, with resolve.ts and esm.ts.

import { createLook } from "./modlook.ts";
import { createCompileCache } from "./compilecache.ts";
import { createModulesBinding } from "./modbinding.ts";
import type { LibOwner } from "./internals.ts";
import type { NodeLib } from "./nodelib.ts";
import type { ModuleSpec } from "./nodemods.ts";
import { Args, ERRNO, OP } from "./protocol.ts";
import type { Answer } from "./guestfs.ts";

export interface NodeLoaderDeps {
	lib: NodeLib;
	path: typeof import("node:path").posix;
	/** The bridge as the program's own requests do not go (NodeLoader.before). */
	sync(op: number, args: Uint8Array): Answer;
	many(requests: [number, Uint8Array][]): Answer[];
	/** The processor of the platform's engine. */
	arch: string;
	stderr(text: string): void;
	/** Any other module of lib/, as the guest has it (nodemods.ts). */
	load(id: string): any;
	/** A built-in module as the program sees it, internal ones too with --expose-internals; undefined: there is none here. */
	builtin(name: string): any;
	/** What is there of a public module that the guest does not have. */
	missing(name: string): any;
	process: any;
	option(name: string): any;
}

/** What is compiled here. */
export const LOADER_COMPILED = /^(module|vm|internal\/(modules\/.+|source_map\/.+|vm|vm\/module|process\/execution|main\/(run_main_module|eval_string|eval_stdin|check_syntax|print_help)))$/;
/** What every program needs, with that of its fs and console: a platform may compile it ahead (NodeLib.ahead). */
const FIRST = [
	"path", "fs", "fs/promises", "internal/fs/utils", "internal/fs/dir", "internal/fs/promises", "internal/fs/watchers", "internal/fs/recursive_watch",
	"internal/options", "internal/util/debuglog", "internal/console/global", "internal/modules/cjs/loader", "internal/modules/helpers", "internal/modules/customization_hooks",
	"internal/modules/typescript", "internal/modules/package_json_reader", "internal/modules/package_map", "internal/modules/run_main",
	"internal/modules/esm/utils", "internal/modules/esm/get_format", "internal/source_map/source_map_cache", "internal/process/execution", "internal/vm",
	"internal/main/run_main_module",
];
/** One step for each, with the platform's modules that it requires. */
export function compileAhead(lib: NodeLib): (() => void)[] {
	const theirs = (id: string) => {
		// (internal/deps are big, and few programs need one.)
		for (const [, name] of lib.source(id).matchAll(/require\('(internal\/(?!deps\/)[^']+)'\)/g)) {
			if (FIRST.includes(name!) || LOADER_COMPILED.test(name!)) continue;
			try {
				lib.require(name!);
			} catch { /* one behind a flag of Node's */ }
		}
	};
	return [() => lib.ahead!(...realmSource(lib)), ...FIRST.map((id) => () => {
		lib.ahead!(lib.source(id), PARAMS, `node:${id}`);
		theirs(id);
	})];
}
/** What nodemods.ts takes from here for the others. */
export const loaderSpec = (load: (id: string) => any): ModuleSpec => ({
	names: ["module", "vm"],
	compiled: /^$/,
	elsewhere: { ids: new RegExp(`${LOADER_COMPILED.source}|^internal/(process/pre_execution|bootstrap/realm)$`), load },
});

/** What process has of the options (patchProcessObject() of the same file). */
const ALIASES = [
	["_eval", "--eval"], ["_print_eval", "--print"], ["_syntax_check_only", "--check"], ["_forceRepl", "--interactive"], ["_preload_modules", "--require"],
	["noProcessWarnings", "--no-warnings"], ["profProcess", "--prof-process"],
] as const;

const REALM = "internal/bootstrap/realm";
const PARAMS = ["exports", "require", "module", "process", "internalBinding", "primordials"];

/** Its last lines are for C++; what it exports is given to none but its own require(). */
const realmSource = (lib: NodeLib) => [`${lib.source(REALM)}\nreturn loaderExports;`, ["process", "getLinkedBinding", "getInternalBinding", "primordials"], `node:${REALM}`] as [string, string[], string];

export type NodeLoader = ReturnType<typeof createNodeLoader>;

export function createNodeLoader(d: NodeLoaderDeps) {
	const { lib, process, option } = d;
	const { enqueueMicrotask } = lib.internalBinding("task_queue") as { enqueueMicrotask(fn: () => void): void };
	const look = createLook({ path: d.path, sync: d.sync, many: d.many, afterTurn: enqueueMicrotask });
	const files = createModulesBinding({ lib, look, path: d.path });
	const cached = createCompileCache({
		lib, process, path: d.path, sync: d.sync, many: d.many, arch: d.arch, stderr: d.stderr,
	});

	const cache = new Map<string, { exports: any }>();
	const own = new Map<string, unknown>();
	const bindings: Record<string, unknown> = {
		modules: { ...files.modules, ...cached.modules },
		contextify: { ...lib.internalBinding("contextify") as object, ...withoutProto(d) },
		module_wrap: lib.internalBinding("module_wrap"),
		fs: files.fs,
		credentials: { ...lib.internalBinding("credentials") as object, safeGetenv: (name: string) => process.env[name] },
	};
	const internalBinding = (name: string): unknown => bindings[name] ?? lib.internalBinding(name);

	/** BuiltinModule, which knows the built-in modules for both loaders: Node's class, whose modules are the guest's. */
	function realm(): any {
		const { builtinIds } = lib.internalBinding("builtins") as { builtinIds: string[] };
		const inner: Record<string, unknown> = {
			builtins: {
				builtinIds, setInternalLoaders() {},
				compileFunction: (id: string) => (_exports: unknown, _require: unknown, module: any) => {
					module.exports = id.startsWith("internal/") && !option("--expose-internals") ? require(id) : d.builtin(id) ?? d.missing(id);
					exec(/^/, "");
				},
			},
			// The platform has set them for the thread.
			errors: { ...lib.internalBinding("errors") as object, setPrepareStackTraceCallback() {}, setEnhanceStackForFatalException() {} },
		};
		const it: { moduleLoadList?: string[] } = {};
		const result: { exports?: any } = {};
		const fn = lib.compile(...realmSource(lib));
		result.exports = fn(it, undefined, (name: string) => inner[name] ?? internalBinding(name), lib.primordials);
		Object.defineProperty(process, "moduleLoadList", { value: it.moduleLoadList, configurable: true, enumerable: true });
		const { BuiltinModule } = result.exports;
		// The loaders ask it about each specifier first: what they will look for can be told from it.
		const { normalizeRequirableId } = BuiltinModule;
		BuiltinModule.normalizeRequirableId = (id: string) => {
			const found = normalizeRequirableId(id);
			if (found === undefined) look.wants(id);
			return found;
		};
		if (!d.builtin("sqlite")) {
			const { sqlite: _, ...versions } = process.versions;
			Object.defineProperty(process, "versions", { value: Object.freeze(versions), enumerable: true });
		} else if (option("--experimental-sqlite")) BuiltinModule.allowRequireByUsers("sqlite");
		if (option("--expose-internals")) BuiltinModule.exposeInternals();
		if (option("--experimental-stream-iter")) for (const id of ["stream/iter", "zlib/iter"]) BuiltinModule.allowRequireByUsers(id);
		return result.exports;
	}

	/** fs for the loaders: what they do in one request each, unless the program has put its own functions in place, which they call as Node's do. */
	function fsOfLoaders(): any {
		const fs = d.builtin("fs");
		// permission.ts looks at what goes through fs.
		if (option("--permission") || option("--permission-audit")) return fs;
		const { readFileSync, realpathSync } = fs;
		const { toPathIfFileURL } = lib.require("internal/url") as { toPathIfFileURL(p: unknown): unknown };
		const { Buffer } = d.builtin("buffer") as typeof import("node:buffer");
		const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });
		const absolute = (p: unknown): string | undefined => {
			p = toPathIfFileURL(p);
			return typeof p === "string" && p[0] === "/" && !p.includes("\0") ? p : undefined;
		};
		return Object.create(fs, {
			readFileSync: {
				value(p: unknown, options?: unknown) {
					const file = fs.readFileSync === readFileSync && (options === undefined || options === "utf8") ? absolute(p) : undefined;
					const bytes = file === undefined ? undefined : look.read(file);
					if (!bytes) return fs.readFileSync(p, options);
					return options ? utf8.decode(bytes) : Buffer.from(bytes);
				},
			},
			realpathSync: {
				value(p: unknown, options?: unknown) {
					const file = fs.realpathSync === realpathSync ? absolute(p) : undefined;
					return (file === undefined ? undefined : look.real(file)) ?? fs.realpathSync(p, options);
				},
			},
		});
	}

	/** lib/internal/process/pre_execution.js, the part of it that is about modules: runtime.ts has set up the rest. */
	function preExecution() {
		const initializeModuleLoaders = (o: { shouldSpawnLoaderHookWorker: boolean; shouldPreloadModules: boolean }): void => {
			require("internal/modules/cjs/loader").initializeCJS();
			require("internal/modules/esm/utils").initializeESM(o.shouldSpawnLoaderHookWorker);
			if (o.shouldPreloadModules) loadPreloadModules();
			initializeFrozenIntrinsics();
		};
		const loadPreloadModules = (): void => {
			const modules = option("--require") as string[];
			if (modules.length) require("internal/modules/cjs/loader").Module._preloadModules(modules);
		};
		const initializeFrozenIntrinsics = (): void => {
			if (!option("--frozen-intrinsics")) return;
			d.load("internal/util").emitExperimentalWarning("Frozen intristics");
			d.load("internal/freeze_intrinsics")();
		};
		const prepare = (expandArgv1: boolean, initialize: boolean, preload = true): string | undefined => {
			let main: string | undefined;
			if (expandArgv1 && process.argv[1] && process.argv[1][0] !== "-") process.argv[1] = main = d.path.resolve(process.cwd(), process.argv[1]);
			for (const [name, from] of ALIASES) {
				const value = option(from);
				if (value) Object.defineProperty(process, name, { value, writable: false, configurable: true, enumerable: true });
			}
			if (option("--enable-source-maps")) process.setSourceMapsEnabled(true);
			require("internal/modules/esm/get_format").initializeExtensionFormatMap();
			if (option("--experimental-vm-modules")) {
				const { Module, SourceTextModule, SyntheticModule } = require("internal/vm/module");
				Object.assign(require("vm"), { Module, SourceTextModule, SyntheticModule });
			}
			if (initialize) initializeModuleLoaders({ shouldSpawnLoaderHookWorker: preload, shouldPreloadModules: preload });
			return main;
		};
		return {
			initializeModuleLoaders, loadPreloadModules, initializeFrozenIntrinsics,
			prepareMainThreadExecution: (expandArgv1 = false, initialize = true) => prepare(expandArgv1, initialize),
			prepareTestRunnerMainExecution: (loadUserModules = true) => prepare(false, true, loadUserModules),
			prepareWorkerThreadExecution: () => prepare(false, false),
			markBootstrapComplete() {},
		};
	}

	/** internal/util, whose pendingDeprecate() asks the platform's options. */
	const util = () => {
		const theirs = d.load("internal/util");
		return option("--pending-deprecation") ? Object.create(theirs, { pendingDeprecate: { value: theirs.deprecate } }) : theirs;
	};

	/**
	 * internal/worker, of which the loaders want the thread for module.register() and --experimental-loader. The
	 * platform's would run the program's hooks on the host's files, so there is none.
	 */
	const hooksThread = () => ({
		InternalWorker: class {
			constructor() {
				throw Object.assign(new Error("module.register() and --experimental-loader are not supported by nodecompat yet; module.registerHooks() is"), { code: "ERR_UNSUPPORTED_OPERATION" });
			}
		},
	});

	const replaced: Record<string, () => unknown> = {
		"internal/worker": hooksThread,
		"internal/util": util,
		[REALM]: realm,
		fs: fsOfLoaders,
		"internal/process/pre_execution": preExecution,
	};

	// As in nodemods.ts: the program can have changed RegExp.prototype, and finds RegExp.$1 and the like empty.
	const { RegExpPrototypeExec: exec } = lib.primordials as { RegExpPrototypeExec(re: RegExp, s: string): unknown };
	const isCompiled = (id: string): boolean => {
		const found = exec(LOADER_COMPILED, id) !== null;
		exec(/^/, "");
		return found;
	};
	function require(id: string): any {
		if (id.startsWith("node:")) id = id.slice(5);
		let m = cache.get(id);
		if (m) return m.exports;
		if (Object.hasOwn(replaced, id)) {
			if (!own.has(id)) own.set(id, replaced[id]!());
			return own.get(id);
		}
		if (!isCompiled(id)) return d.load(id);
		m = { exports: {} };
		cache.set(id, m);
		const fn = lib.compile(lib.source(id), PARAMS, `node:${id}`);
		fn(m.exports, require, m, process, internalBinding, lib.primordials);
		// The program's: process has a copy of this module of its own (processbinding.ts).
		if (id === "internal/process/execution") m.exports.hasUncaughtExceptionCaptureCallback = () => !!process.hasUncaughtExceptionCaptureCallback?.();
		return m.exports;
	}

	// What lib/internal/bootstrap/node.js gives process that is about modules.
	const sourceMaps = () => require("internal/source_map/source_map_cache");
	Object.defineProperty(process, "sourceMapsEnabled", { enumerable: true, configurable: true, get: () => sourceMaps().getSourceMapsSupport().enabled });
	process.setSourceMapsEnabled = function setSourceMapsEnabled(val: unknown): void {
		sourceMaps().setSourceMapsSupport(val, { __proto__: null, nodeModules: val, generatedCode: val });
	};
	(lib.internalBinding("errors") as any).setMaybeCacheGeneratedSourceMap((...a: unknown[]) => sourceMaps().maybeCacheGeneratedSourceMap(...a));
	Object.defineProperties(process.features, {
		require_module: { enumerable: true, configurable: true, get: () => option("--require-module") },
		typescript: { enumerable: true, configurable: true, get: () => (option("--experimental-transform-types") ? "transform" : option("--strip-types") ? "strip" : false) },
	});
	process.dlopen = (_module: unknown, filename: unknown): never => {
		const { errno, data } = d.sync(OP.READFILE, new Args().str(d.path.resolve(String(filename))).done());
		// As the guest's own dlopen() says it, as far as that goes.
		const why = errno ? `cannot open shared object file: ${ERRNO[errno]?.[1].replace(/^./, (c) => c.toUpperCase())}` : data.length < 64 ? "file too short"
			: String(data.subarray(0, 4)) !== "127,69,76,70" ? "invalid ELF header" : "native addons cannot run on the host's engine";
		throw Object.assign(new Error(`${filename}: ${why}`), { code: "ERR_DLOPEN_FAILED" });
	};
	restrictProto(option("--disable-proto"), Object.prototype);

	return {
		require,
		/** What the program gets of these with --expose-internals (internals.ts). */
		owner: {
			owns: isCompiled, get: require,
			binding: (name) => (["modules", "contextify", "module_wrap"].includes(name) ? bindings[name] : undefined),
		} satisfies LibOwner,
		/** A worker thread of the program's: what lib/internal/main/worker_thread.js does once it is set up. */
		startWorker(kind: false | "classic" | "data-url", what: string): void {
			const { prepareWorkerThreadExecution, initializeModuleLoaders } = require("internal/process/pre_execution");
			prepareWorkerThreadExecution();
			initializeModuleLoaders({ shouldSpawnLoaderHookWorker: true, shouldPreloadModules: true });
			if (!kind) return require("internal/modules/cjs/loader").Module.runMain(what);
			if (kind === "data-url") return void require("internal/modules/run_main").runEntryPointWithESMLoader((loader: any) => loader.import(what, undefined, { __proto__: null }, undefined, true));
			const type = option("--input-type"), run = require("internal/process/execution");
			Object.defineProperty(process, "_eval", { value: what, configurable: true, enumerable: true });
			if (type === "module") run.evalModuleEntryPoint(what);
			else if (type === "module-typescript") run.parseAndEvalModuleTypeScript(what, false);
			else if (type === "commonjs") run.evalScript("[worker eval]", what);
			else if (type === "commonjs-typescript") run.parseAndEvalCommonjsTypeScript("[worker eval]", what);
			else (option("--strip-types") ? run.evalTypeScript : run.evalScript)("[worker eval]", what);
		},
		builtinModule: (): any => require(REALM).BuiltinModule,
		/** The modules of --require are being loaded. */
		preloading: (): boolean => require("internal/modules/cjs/loader").Module.prototype.isPreloading,
		/** process.getBuiltinModule(). */
		builtin(id: string): any {
			(lib.require("internal/validators") as any).validateString(id, "id");
			const { BuiltinModule } = require(REALM);
			const name = BuiltinModule.normalizeRequirableId(id);
			return name ? BuiltinModule.map.get(name).compileForPublicLoader() : undefined;
		},
		/** The program is about to make a request of its own: what the loaders have seen may not hold after it. */
		before: look.before,
		/** The program ends. */
		end: cached.persist,
		forget: look.forget,
	};
}

/** --disable-proto, which C++ applies to each new context. */
const PROTO = `(mode, proto, error) => {
	if (mode === "delete") delete proto.__proto__;
	else if (mode === "throw") {
		const fail = () => { throw error(); };
		Object.defineProperty(proto, "__proto__", { get: fail, set: fail, enumerable: false, configurable: true });
	}
}`;
function restrictProto(mode: string | undefined, proto: object, run: (code: string) => any = globalThis.eval): void {
	if (mode) run(PROTO)(mode, proto, () => Object.assign(new Error("Accessing Object.prototype.__proto__ has been disallowed with --disable-proto=throw"), { code: "ERR_PROTO_ACCESS" }));
}
/** contextify's makeContext() with it. */
function withoutProto(d: NodeLoaderDeps): object {
	const mode = d.option("--disable-proto");
	if (!mode) return {};
	const { makeContext } = d.lib.internalBinding("contextify") as any;
	const vm = d.lib.require("vm") as typeof import("node:vm");
	return {
		makeContext(object: unknown, ...rest: unknown[]) {
			const made = makeContext(object, ...rest), context = made ?? object;
			restrictProto(mode, vm.runInContext("Object.prototype", context), (code) => vm.runInContext(code, context));
			return made;
		},
	};
}
