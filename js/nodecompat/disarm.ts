// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// What keeps a guest program from the host on Node. The program runs in a
// thread of the host's own process, in one realm with the runtime and with
// Node's lib/, so it can get at objects that nobody meant to give it: by the
// `constructor` of a native object, by its own function in a prototype that
// the runtime or lib/ calls, by a debugger. This does not try to hide all of
// them. It takes the power out of them, before anything of the program runs:
//
// - The thread has Node's permission model on (node.ts), so that C++ refuses
//   files, processes, native modules, the inspector (unless the host allows
//   it), WASI and reports.
// - That does not cover the network, signals, V8's flags, descriptors that are
//   open already and what tells about the machine. Of each native binding
//   only what is listed here still works, for good: what lib/ takes from it
//   later is the same function that refuses.
// - V8 trusts a code cache, whoever wrote it: codecache.ts sees to those.
// - A thread the program starts needs the platform's Worker, and one that is
//   made with other options has no such limits. The class is known to this
//   file alone: startThread() starts threads that are as this one is.
//
// This is the first thing worker-node.ts imports, and that is what --require
// names in the options of the program's worker (node.ts), which threads
// inherit. It runs before the script of a thread, whatever the message that
// names the script says. The platform's loader cannot read a file after it.

import { guardCodeCache } from "./codecache.ts";

const real = process;
const { createRequire } = real.getBuiltinModule("node:module");
const require = createRequire(import.meta.url);
// (It warns that it is for tests.)
const { emitWarning } = real;
real.emitWarning = () => {};
const { internalBinding, primordials } = require("internal/test/binding") as { internalBinding(name: string): any; primordials: any };
real.emitWarning = emitWarning;

const ALL = true;
/** The functions of native bindings that stay; none of a binding that is not here. Data (constants, arrays) always does. */
const KEPT: Record<string, true | readonly string[]> = {
	// About the engine and memory alone.
	async_context_frame: ALL, async_wrap: ALL, block_list: ALL, buffer: ALL, builtins: ALL, cjs_lexer: ALL, config: ALL, constants: ALL, crypto: ALL, diagnostics_channel: ALL,
	encoding_binding: ALL, errors: ALL, http2: ALL, http_parser: ALL, icu: ALL, ipc_serdes: ALL, js_stream: ALL, js_udp_wrap: ALL, locks: ALL, messaging: ALL, mksnapshot: ALL,
	module_wrap: ALL, options: ALL, performance: ALL, permission: ALL, serdes: ALL, stream_pipe: ALL, stream_wrap: ALL, string_decoder: ALL, symbols: ALL, task_queue: ALL,
	timers: ALL, tls_wrap: ALL, types: ALL, url: ALL, url_pattern: ALL, util: ALL, uv: ALL, wasm_web_api: ALL, zlib: ALL,
	blob: ["createBlob", "storeDataObject", "getDataObject", "revokeObjectURL", "concat"],
	cares_wrap: ["canonicalizeIP", "convertIpv6StringToBuffer", "strerror", "GetAddrInfoReqWrap", "GetNameInfoReqWrap", "QueryReqWrap"],
	contextify: ["makeContext", "ContextifyScript", "compileFunction", "measureMemory", "compileFunctionForCJSLoader", "containsModuleSyntax", "watchdogHasPendingSigint"],
	// (This thread's copy of the environment, which has nothing of the host's.)
	credentials: ["safeGetenv"],
	fs: ["FSReqCallback"],
	heap_utils: ["buildEmbedderGraph", "createHeapSnapshotStream"],
	inspector: ["consoleCall", "setConsoleExtensionInstaller", "asyncTaskScheduled", "asyncTaskCanceled", "asyncTaskStarted", "asyncTaskFinished", "registerAsyncHook", "isEnabled", "emitProtocolEvent", "setupNetworkTracking", "putNetworkResource"],
	modules: ["setLazyPathHelpers"],
	// lib/os.js asks for the first when it is loaded. The program does run on these processors.
	os: ["getOSInformation", "getCPUs", "getAvailableParallelism"],
	pipe_wrap: ["PipeConnectWrap"],
	process_methods: [
		"hrtime", "hrtimeBigInt", "memoryUsage", "constrainedMemory", "availableMemory", "rss", "cpuUsage", "threadCpuUsage", "resourceUsage", "uptime",
		"_getActiveRequests", "_getActiveHandles", "getActiveResourcesInfo", "patchProcessObject", "setEmitWarningSync",
		// Of a thread: it ends the thread.
		"reallyExit",
	],
	// Without start(), see below: netbinding.ts closes such objects, for the order of its callbacks.
	signal_wrap: ["Signal"],
	sea: ["isSea", "isExperimentalSeaWarningNeeded"],
	tcp_wrap: ["TCPConnectWrap"],
	trace_events: ["hasAgent", "getEnabledCategories", "setTraceCategoryStateUpdateHandler", "getCategoryEnabledBuffer", "isTraceCategoryEnabled", "trace"],
	udp_wrap: ["SendWrap"],
	v8: [
		"cachedDataVersionTag", "updateHeapStatisticsBuffer", "updateHeapCodeStatisticsBuffer", "getCppHeapStatistics", "updateHeapSpaceStatisticsBuffer",
		"startCpuProfile", "stopCpuProfile", "isStringOneByteRepresentation", "getHashSeed", "GCProfiler",
	],
};
/** Of those that stay whole: what is about the whole process (which FIPS mode set in a thread even ends), or the machine's certificates. */
const EXCEPT: Record<string, readonly string[]> = {
	crypto: ["setFipsCrypto", "addBlockedSPKIForTesting", "clearBlockedSPKIsForTesting", "startLoadingCertificatesOffThread", "getSystemCACertificates", "getExtraCACertificates", "setEngine"],
	// Addresses in the process.
	util: ["getExternalValue"],
};
/** The bindings that are there to be emptied: those lib/ uses, by name, and whatever this list does not know. */
const names = (): Set<string> => {
	const all = new Set(Object.keys(KEPT));
	const natives = internalBinding("builtins").natives as Record<string, string>;
	const call = "internalBinding('";
	for (const id in natives) {
		if (id.startsWith("internal/deps/")) continue; // big, and they use none
		const source = natives[id]!;
		// (A regular expression takes 15 ms for all of them, this takes 2.)
		for (let at = source.indexOf(call); at >= 0; at = source.indexOf(call, at)) {
			at += call.length;
			all.add(source.slice(at, source.indexOf("'", at)));
		}
	}
	return all;
};

/** What stands where something of the host's was. It can be called and constructed, and does neither. */
function refusal(what: string): any {
	return function () {
		throw Object.assign(new Error(`${what} would reach the host, not the guest: nodecompat does not have it`), { code: "ERR_ACCESS_DENIED" });
	};
}
/** A class whose objects can be made, as lib/dns.js does when it is loaded, but do nothing. (The native one reads the host's resolv.conf.) */
function powerless(what: string, native: any): any {
	const inert = function () {};
	for (const name of Object.getOwnPropertyNames(native.prototype)) put(inert.prototype, name, refusal(name === "constructor" ? what : `${what}.${name}`));
	return inert;
}
/** What is called without the program asking for anything of the host. */
const INSTEAD: Record<string, (native: any) => unknown> = {
	__proto__: null as any,
	ChannelWrap: (native) => powerless("ChannelWrap", native),
	// lib/tls.js does it early to save time: they are loaded when they are used.
	startLoadingCertificatesOffThread: () => () => {},
	// The platform's loader asks for it when it is given a file of the guest's to load: the host's directories have none for it.
	getNearestParentPackageJSON: () => () => undefined,
	// They take the host's SIGINT for the program's while its code runs (the REPL; vm's breakOnSigint, below).
	startSigintWatchdog: () => () => true,
	stopSigintWatchdog: () => () => false,
};
/** For good: neither the program nor lib/ gets it back. */
function put(on: any, key: string, value: unknown): void {
	Object.defineProperty(on, key, { value, writable: false, configurable: false, enumerable: Object.getOwnPropertyDescriptor(on, key)?.enumerable ?? true });
}

const { Worker } = internalBinding("worker");
const { setFlagsFromString } = internalBinding("v8");
const { runInNewContext } = real.getBuiltinModule("node:vm");
const { keys } = Object;
const { apply } = Reflect;
const { close } = internalBinding("messaging").MessagePort.prototype;
const { async_hook_fields: hookFields, constants: { kInit } } = internalBinding("async_wrap") as { async_hook_fields: Uint32Array; constants: Record<string, number> } as any;
const nativeEnv = real.env;
/** As node.ts or the thread that made this one gave them, which is startThread(). */
const EXEC_ARGV = Object.freeze([...real.execArgv]);

// A thread with other options than these was not made by us (its environment can have had more, NODE_OPTIONS), and runs nothing.
/** The host lets the program have the inspector (node.ts). NODE_OPTIONS would not be among these. */
const INSPECT = EXEC_ARGV.includes("--allow-inspector");
const may = (scope: string, reference?: string) => internalBinding("permission").has(scope, reference);
if (!(real as any).permission || may("child") || may("addon") || may("wasi") || may("inspector") !== INSPECT || may("fs.read", "/") || may("fs.write", "/")) {
	(real as any).reallyExit(70);
	throw new Error("not a thread of nodecompat's");
}

for (const name of names()) {
	let kept = KEPT[name];
	const except = EXCEPT[name];
	// Sessions with this thread. The port and the main thread's are the host's all the same (inspectorbinding.ts).
	if (name === "inspector" && INSPECT) kept = [...kept as readonly string[], "Connection", "waitForDebugger", "callAndPauseOnStart"];
	if (kept === ALL && !except) continue;
	let binding: any;
	try {
		binding = internalBinding(name);
	} catch {
		continue; // not in this Node
	}
	for (const key of Object.getOwnPropertyNames(binding)) {
		const value = binding[key];
		if (typeof value !== "function" || (except ? !except.includes(key) : (kept as readonly string[] | undefined)?.includes(key))) continue;
		// An object of it that lib/ has already leads back to the class.
		const { prototype } = value;
		put(binding, key, INSTEAD[key]?.(value) ?? refusal(`${name}.${key}`));
		if (prototype && Object.hasOwn(prototype, "constructor")) put(prototype, "constructor", refusal(key));
	}
}

put(internalBinding("signal_wrap").Signal.prototype, "start", refusal("Signal.start"));
{
	const script = internalBinding("contextify").ContextifyScript.prototype;
	const native = script.runInContext;
	// (With a name: the REPL looks for its own frames by those that have none.)
	put(script, "runInContext", function runInContext(this: unknown, context: unknown, timeout: unknown, displayErrors: unknown, _breakOnSigint: unknown, breakOnFirstLine: unknown) {
		return apply(native, this, [context, timeout, displayErrors, false, breakOnFirstLine]);
	});
}
guardCodeCache({ internalBinding, primordials, require, put });
// It writes to the host's stderr.
put(internalBinding("tls_wrap").TLSWrap.prototype, "enableTrace", () => {});

// What lib/ took from the bindings while Node started.
{
	const worker = require("internal/worker"), threads = real.getBuiltinModule("node:worker_threads");
	for (const name of ["Worker", "InternalWorker"]) {
		put(worker[name].prototype, "constructor", refusal(name));
		Object.setPrototypeOf(worker[name], Function.prototype);
		put(worker, name, refusal(name));
	}
	put(threads, "Worker", worker.Worker);
	put(require("internal/net"), "makeSyncWrite", refusal("makeSyncWrite"));
	const helpers = require("internal/modules/helpers");
	for (const name of ["enableCompileCache", "flushCompileCache"]) put(helpers, name, refusal(name));
	put(require("internal/blob"), "createBlobFromFilePath", refusal("createBlobFromFilePath"));
}
for (const name of ["_kill", "_debugProcess", "_debugEnd", "_startProfilerIdleNotifier", "_stopProfilerIdleNotifier", "_linkedBinding", "binding", "dlopen", "execve", "kill", "loadEnvFile", "abort", "chdir", "openStdin"]) {
	if (name in real) put(real, name, refusal(`process.${name}`));
}
// (processbinding.ts puts the program's there.)
(real as any)._rawDebug = refusal("process._rawDebug");
const { getBuiltinModule } = real;
/** The platform's public modules, for the runtime. */
export const builtin = (name: string): any => getBuiltinModule(name);
put(real, "getBuiltinModule", refusal("process.getBuiltinModule"));
put(real, "report", undefined);

/**
 * Broadcast channels and locks are the whole process's, by name: a program's are its own from here on, not the host's or
 * another program's. `scope`: what the host gave this program (InitMessage).
 */
export function ownNames(scope: string): void {
	const prefix = `nodecompat:${scope}:`;
	const messaging = internalBinding("messaging"), locks = internalBinding("locks");
	const { broadcastChannel } = messaging, { request, query } = locks;
	put(messaging, "broadcastChannel", (name: unknown) => broadcastChannel(prefix + name));
	put(locks, "request", (name: unknown, client: unknown, mode: unknown, steal: unknown, ifAvailable: unknown, cb: (lock: any) => unknown) =>
		apply(request, locks, [prefix + name, client, mode, steal, ifAvailable, (lock: any) => cb(lock && { name, mode: lock.mode })]));
	put(locks, "query", async () => {
		const all: any = await apply(query, locks, []);
		const ours = (list: any[]) => list.filter((l) => l.name.startsWith(prefix)).map((l) => ({ ...l, name: l.name.slice(prefix.length) }));
		return { held: ours(all.held), pending: ours(all.pending) };
	});
	// lib/ has taken the first already, for this class: it is made with the name that counts, and then shows the program's.
	const threads = getBuiltinModule("node:worker_threads") as any;
	const Native = threads.BroadcastChannel;
	const probe = new Native(prefix);
	const kName = Object.getOwnPropertySymbols(probe).find((k) => probe[k] === prefix)!;
	probe.close();
	const { construct } = Reflect;
	const Channel = function BroadcastChannel(this: unknown, name: unknown) {
		if (!new.target || !arguments.length) return construct(Native, [], new.target ?? Native); // the errors are its own
		const own = `${name}`, channel = construct(Native, [prefix + own], new.target);
		channel[kName] = own;
		return channel;
	};
	Object.defineProperty(Channel, "length", { value: 1 });
	Object.defineProperty(Channel, "prototype", { value: Native.prototype, writable: false });
	Object.setPrototypeOf(Channel, Object.getPrototypeOf(Native));
	put(Native.prototype, "constructor", Channel);
	put(threads, "BroadcastChannel", Channel);
	Object.defineProperty(globalThis, "BroadcastChannel", { value: Channel, writable: true, configurable: true, enumerable: false });
}

/** The environment without what Node itself would act on when a thread starts. */
function safeEnv(env: Record<string, string>): Record<string, string> {
	const copy = { __proto__: null } as unknown as Record<string, string>;
	const all = keys(env);
	for (let i = 0; i < all.length; i++) {
		const name = `${all[i]}`;
		if (!(name[0] === "N" && name[1] === "O" && name[2] === "D" && name[3] === "E" && name[4] === "_")) copy[name] = `${env[name]}`;
	}
	return copy;
}

/** The platform's native object for a new thread, which runs what it is told to on this file. `env`: undefined for this thread's own, shared. */
export function startThread(env: Record<string, string> | undefined, limits: Float64Array, trackUnmanagedFds: boolean, name: string): any {
	if (!env) delete nativeEnv.NODE_OPTIONS;
	return new Worker(null, env && safeEnv(env), EXEC_ARGV, limits, trackUnmanagedFds, false, name);
}

/** What Node does not take of a worker's own options: it says so from an object that is never started. */
export function invalidOptions(execArgv: string[] | undefined, nodeOptions: string | undefined, limits: Float64Array): { invalidExecArgv?: string[]; invalidNodeOptions?: string[] } {
	const args: string[] | undefined = execArgv && [];
	if (args) for (let i = 0; i < execArgv!.length; i++) args[i] = `${execArgv![i]}`;
	const env = nodeOptions ? { NODE_OPTIONS: `${nodeOptions}` } : null;
	// Such a thread would have the options the program asks for. A hook of async_hooks would be given the object.
	const init = hookFields[kInit]!;
	hookFields[kInit] = 0;
	try {
		const { invalidExecArgv, invalidNodeOptions, messagePort } = new Worker(null, env, args, limits, false, false, "");
		if (messagePort) apply(close, messagePort, []);
		return { invalidExecArgv, invalidNodeOptions };
	} finally {
		hookFields[kInit] = init;
	}
}

/** The function --expose-gc gives. The flag is the whole process's, and only new contexts look at it: on for the one that gives the function. */
export function gc(): unknown {
	exposeGc(true);
	const collect = runInNewContext("gc");
	exposeGc(false);
	return collect;
}
/** The one flag that v8.setFlagsFromString() of a program sets. */
export function exposeGc(on: boolean): void {
	setFlagsFromString(on ? "--expose-gc" : "--no-expose-gc");
}
