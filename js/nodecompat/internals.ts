// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Node's internal modules and bindings for the program itself: what
// --expose-internals lets it require ("internal/...", with internalBinding and
// primordials in internal/test/binding), and process.binding(). There are
// several copies of lib/ here: those compiled on the guest (nodemods.ts,
// nodefs.ts, nodechild.ts) and the platform's. The program gets the very one
// that its public modules use, as errors, symbols and state are compared:
//
// 1. the copy a loader has compiled for the guest, if one has;
// 2. the platform's, for what is not about files, processes or sockets
//    (PLATFORM): that is what the platform's public modules, which the
//    program has, are made of;
// 3. otherwise one compiled here, with the program's process and the bindings
//    below.
//
// A binding is the guest's, or one of the platform's that reaches no more than
// the public modules do; any other is refused, so that none of this leads to
// the host.

import { matches, type NodeLib } from "./nodelib.ts";

/** A loader that has its own copies of some modules and bindings. */
export interface LibOwner {
	owns(id: string): boolean;
	get(id: string): any;
	/** undefined: it has none of its own by that name. */
	binding?(name: string): unknown;
}

export interface InternalsDeps {
	lib: NodeLib;
	/** The first that has it gives it. */
	owners: readonly LibOwner[];
	/** A public built-in module as the program sees it. */
	builtin(name: string): any;
	/** The names of the public modules, "node:" being part of those that need it. */
	names(): readonly string[];
	/** BuiltinModule of the program's loaders, where they are Node's (nodeloader.ts). */
	builtinModule: (() => any) | undefined;
	process: any;
	/** fs.openAsBlob's, on the guest's files (nodefs.ts). */
	createBlobFromFilePath: unknown;
	/** The bindings are the program's own, all of them (Platform.bare). */
	bare?: boolean;
	/** The program runs under Node's permission model. */
	permission: boolean;
	/** The program may use the inspector (host.ts). */
	inspect: boolean;
	/** The modules of --require are being loaded. */
	preloading(): boolean;
}

const PLATFORM = new RegExp(`^internal/(${[
	"abort_controller", "assert", "assert/.+", "async_context_frame", "async_hooks", "async_local_storage/.+", "blocklist", "buffer", "cli_table", "console/constructor", "constants",
	"crypto/.+", "data_url", "deps/(acorn|cjs-module-lexer|minimatch)/.+", "encoding", "encoding/.+", "error_serdes", "errors", "errors/.+", "event_target", "events/.+",
	"file", "fixed_queue", "freelist", "freeze_intrinsics", "heap_utils", "histogram", "http", "linkedlist", "locks", "mime", "per_context/.+", "perf/.+", "priority_queue",
	"process/(promises|task_queues)", "promise_hooks", "querystring", "socketaddress", "streams/(?!fast-utf8).+", "test/transfer", "timers", "trace_events_async_hooks",
	"url", "util", "util/(?!colors|inspector|trace_sigint).+", "v8/startup_snapshot", "validators", "vm", "vm/module", "webidl", "webstreams/.+", "worker/(clone_dom_exception|io|js_transferable)",
].join("|")})$`);

/** The platform's bindings that reach nothing of the host. */
const PLATFORM_BINDINGS = new Set([
	"async_context_frame", "async_wrap", "block_list", "buffer", "builtins", "cjs_lexer", "config", "constants", "contextify", "crypto", "encoding_binding", "encoding_methods",
	"errors", "http2", "http_parser", "icu", "ipc_serdes", "js_stream", "js_udp_wrap", "locks", "messaging", "mksnapshot", "module_wrap", "performance",
	"serdes", "stream_pipe", "stream_wrap", "string_decoder", "symbols", "task_queue", "timers", "tls_wrap", "types", "url", "url_pattern", "util", "uv", "wasm_web_api", "zlib",
]);
/** What only the platform's own start is to call. */
const NOT_GIVEN: Record<string, readonly string[]> = {
	builtins: ["setInternalLoaders"],
};
/** Of a binding that is about the process, what is about time and memory. */
const PROCESS_METHODS = [
	"hrtime", "hrtimeBigInt", "hrtimeBuffer", "uptime", "memoryUsage", "constrainedMemory", "availableMemory", "rss", "cpuUsage", "threadCpuUsage", "resourceUsage",
	"_getActiveRequests", "_getActiveHandles", "getActiveResourcesInfo", "setEmitWarningSync", "_rawDebug", "loadEnvFile",
];
/** process.binding() has these (internal/bootstrap/realm). */
const PUBLIC_BINDINGS = new Set([
	"buffer", "cares_wrap", "config", "constants", "contextify", "fs", "fs_event_wrap", "icu", "inspector", "js_stream", "os", "pipe_wrap", "process_wrap", "spawn_sync",
	"stream_wrap", "tcp_wrap", "tls_wrap", "tty_wrap", "udp_wrap", "uv", "zlib",
]);
/** Not even with --expose-internals. */
const REALM = "internal/bootstrap/realm";

export type Internals = ReturnType<typeof createInternals>;

export function createInternals(d: InternalsDeps) {
	const { lib } = d;
	const cache = new Map<string, { exports: any }>();
	const bindings = new Map<string, unknown>();

	const ownBinding = (name: string): unknown => {
		for (const o of d.owners) {
			const b = o.binding?.(name);
			if (b !== undefined) return b;
		}
		return undefined;
	};
	const some = (o: any, names: readonly string[]) => Object.defineProperties({}, Object.fromEntries(names.filter((n) => n in o)
		.map((n) => [n, Object.getOwnPropertyDescriptor(o, n) ?? { value: o[n], writable: true, enumerable: true, configurable: true }])));
	/** Bindings that are more than the owners or the platform have, or less. `own`: an owner's. */
	const made: Record<string, (own: any) => unknown> = {
		// The program's environment and user.
		credentials: (own) => own ?? ({
			safeGetenv: (name: string) => d.process.env[name],
			getTempDir: () => d.builtin("os").tmpdir(),
			implementsPosixCredentials: true,
			...some(d.process, ["getuid", "geteuid", "getgid", "getegid", "getgroups"]),
		}),
		process_methods: (own) => ({ ...some(own ?? lib.internalBinding("process_methods"), PROCESS_METHODS), cwd: () => d.process.cwd(), umask: (m?: number) => d.process.umask(m), chdir: (dir: string) => d.process.chdir(dir) }),
		os: (own) => {
			if (own) return own;
			const os = d.builtin("os") as typeof import("node:os");
			return {
				getHostname: () => os.hostname(),
				getHomeDirectory: () => os.homedir(),
				getUserInfo: () => os.userInfo(),
				getAvailableParallelism: () => os.availableParallelism(),
				getOSInformation: () => [os.type(), os.version(), os.release(), os.machine()],
				isBigEndian: false,
			};
		},
		// Without --permission a program may do all.
		...d.permission ? {} : { permission: (own) => own ?? { has: () => true, drop() {} } },
		...d.inspect ? {} : { config: () => ({ ...(lib.internalBinding("config") as object), hasInspector: false }) },
		// Data in memory; the one that reads a file is nodefs.ts's.
		blob: () => {
			const { createBlobFromFilePath: _, ...rest } = lib.internalBinding("blob") as any;
			return rest;
		},
	};
	function internalBinding(name: string): any {
		if (bindings.has(name)) return bindings.get(name);
		let b = ownBinding(name);
		if (Object.hasOwn(made, name)) b = made[name]!(b);
		// Its objects are the platform's threads, which run the host's files as well (workers.ts).
		if (name === "worker" && !d.bare) b = undefined;
		if (b === undefined) {
			if (!d.bare && !PLATFORM_BINDINGS.has(name)) {
				lib.internalBinding(name); // none by that name: Node's error
				throw Object.assign(new Error(`Node's internalBinding('${name}') would reach the host, not the guest: nodecompat does not have it`), { code: "ERR_UNSUPPORTED_BUILTIN" });
			}
			b = lib.internalBinding(name);
			if (NOT_GIVEN[name]) b = some(b, Object.keys(b as object).filter((k) => !NOT_GIVEN[name]!.includes(k)));
		}
		bindings.set(name, b);
		return b;
	}

	const replaced: Record<string, () => unknown> = {
		// (makeSyncWrite() is for Windows. It would write to a descriptor of the host's.)
		"internal/net": () => {
			const { makeSyncWrite: _, ...rest } = lib.require("internal/net") as any;
			return rest;
		},
		"internal/blob": () => ({ ...(lib.require("internal/blob") as object), createBlobFromFilePath: d.createBlobFromFilePath }),
		[REALM]: () => {
			if (d.builtinModule) return { BuiltinModule: d.builtinModule(), internalBinding, require: requireFor };
			const names = d.names();
			const known = (id: string) => names.includes(id) || lib.source(id) !== undefined;
			const withoutScheme = (id: string) => names.includes(id) || id.startsWith("internal/");
			const BuiltinModule = {
				exists: known,
				canBeRequiredByUsers: (id: string) => names.includes(id) || names.includes(`node:${id}`),
				canBeRequiredWithoutScheme: withoutScheme,
				normalizeRequirableId: (id: string) => (names.includes(id) ? id.replace(/^node:/, "") : id.startsWith("node:") && names.includes(id.slice(5)) ? id.slice(5) : undefined),
				isBuiltin: (id: string) => names.includes(id) || (id.startsWith("node:") && names.includes(id.slice(5))),
				getSchemeOnlyModuleNames: () => names.filter((n) => n.startsWith("node:")).map((n) => n.slice(5)),
				getAllBuiltinModuleIds: () => [...names],
			};
			return { BuiltinModule, internalBinding, require: requireFor };
		},
	};
	const own = new Map<string, unknown>();

	/** An internal module; undefined: Node has none by that name. */
	function internal(id: string): any {
		if (Object.hasOwn(replaced, id)) {
			if (!own.has(id)) own.set(id, replaced[id]!());
			return own.get(id);
		}
		const owner = d.owners.find((o) => o.owns(id));
		if (owner) return owner.get(id);
		if (matches(PLATFORM, id)) return lib.source(id) === undefined ? undefined : lib.require(id);
		let m: { exports: any; isPreloading?: boolean } | undefined = cache.get(id);
		if (m) return m.exports;
		const source = lib.source(id);
		if (source === undefined) return undefined;
		m = { exports: {}, isPreloading: d.preloading() };
		cache.set(id, m);
		try {
			const fn = lib.compile(source, ["exports", "require", "module", "process", "internalBinding", "primordials"], `node:${id}`);
			fn(m.exports, id.startsWith("internal/deps/") ? requireInDeps : requireFor, m, d.process, internalBinding, lib.primordials);
		} catch (e) {
			cache.delete(id);
			throw e;
		}
		return m.exports;
	}
	/** require() of a module that is compiled here. */
	function requireFor(id: string): any {
		if (id.startsWith("node:")) id = id.slice(5);
		const m = id.startsWith("internal/") ? internal(id) : d.builtin(id) ?? (id.startsWith("_") ? lib.require(id) : undefined);
		if (m === undefined) throw new TypeError(`Missing internal module '${id}'`);
		return m;
	}
	const requireInDeps = (id: string): any => requireFor(id.startsWith("node:") || id.startsWith("internal/") || lib.source(id) !== undefined ? id : `internal/deps/${id}`);

	return {
		internalBinding,
		/** require() by the program, with --expose-internals. */
		get: (id: string): any => (id === REALM ? undefined : internal(id)),
		/** process.binding() */
		processBinding(name: unknown): unknown {
			name = String(name);
			if (name === "natives" || name === "util") return internal("internal/legacy/processbinding")[name as string]();
			if (!PUBLIC_BINDINGS.has(name as string)) throw new Error(`No such module: ${name}`);
			return internalBinding(name as string);
		},
	};
}
