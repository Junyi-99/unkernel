// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The worker for Node (and Node-like hosts), loaded by --require (node.ts): runs runtime.ts with Node's own
// modules for what does not touch the guest (path, events, stream, util,
// buffer, crypto, zlib, ...).

import * as host from "./disarm.ts"; // first
import type { NodeLib } from "./nodelib.ts";
import { compileAhead } from "./nodeloader.ts";
import { run, type InitMessage, type Port } from "./runtime.ts";
import type { MessagePort } from "node:worker_threads";
import type { WorkerBoot } from "./workers.ts";

// No static import of a node: builtin here (also not of node:module, node:process, node:vm or node:worker_threads):
// the ESM engine caches builtins by URL, and one loaded here would be the platform's own for the guest's `import` too.
// The runtime replaces the global `process` by the guest's: keep the real one.
const real = process;
const { createRequire, registerHooks } = host.builtin("node:module") as typeof import("node:module");
const vm = host.builtin("node:vm") as typeof import("node:vm");
const { parentPort, receiveMessageOnPort, workerData } = host.builtin("node:worker_threads") as typeof import("node:worker_threads");
const port = parentPort!;
// Using the constant makes Node warn (on the host's stderr, not the guest's) that it is experimental.
const emitWarning = process.emitWarning;
/** The program runs on the platform's own loaders. */
let hooked = false;
/** Where the program's process takes them (runtime.ts). */
let takeWarning: typeof process.emitWarning | undefined;
process.emitWarning = function (this: unknown, w: any, ...rest: any[]) {
	if (typeof w === "string" && ((hooked && w.includes("USE_MAIN_CONTEXT_DEFAULT_LOADER")) || w.includes("internal testing only"))) return;
	return takeWarning ? (takeWarning as any)(w, ...rest) : (emitWarning as any).call(this, w, ...rest);
} as typeof process.emitWarning;
const defaultLoader = vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER;
const require = createRequire(import.meta.url);

function asPort(p: MessagePort): Port {
	const listeners: Array<(m: any) => void> = [];
	/** Taken from the port by arrived(). */
	const early: unknown[] = [];
	const tell = (m: unknown) => listeners.forEach((cb) => cb(m)); // no iterator: a program may have taken Array's away
	const flush = () => {
		try {
			while (early.length) tell(early.shift());
		} finally { // after an error of the program's too
			if (early.length) setImmediate(flush);
		}
	};
	return {
		post: (m, t) => p.postMessage(m, t as any),
		onMessage(cb) {
			if (listeners.push(cb) > 1) return;
			p.on("message", (m) => {
				if (!early.length) return tell(m);
				early.push(m);
				flush();
			});
		},
		ref: (on) => (on ? p.ref() : p.unref()),
		arrived() {
			for (let m; (m = receiveMessageOnPort(p));) if (early.push(m.message) === 1) setImmediate(flush);
			return early;
		},
	};
}

// Node's own lib/ for nodelib.ts: its sources and internal modules, which node.ts makes reachable with
// --expose-internals.
/**
 * They are loaded when asked for, which can be while the program runs, so not by the platform's require(): that asks the
 * hooks, tells diagnostics channels, and calls methods the program can have changed. This is what it ends with itself.
 */
function platformInternals(): (id: string) => unknown {
	const { loadBuiltinModule } = require("internal/modules/helpers") as { loadBuiltinModule(id: string): { exports: unknown } | undefined };
	return (id) => {
		const m = loadBuiltinModule(id);
		if (!m) throw Object.assign(new Error(`Cannot find module '${id}'`), { code: "MODULE_NOT_FOUND" });
		return m.exports;
	};
}

function loadNodeLib(): NodeLib | undefined {
	/** Compiled while there was no program yet. */
	const ahead = new Map<string, Function>();
	try {
		const { internalBinding, primordials } = require("internal/test/binding");
		const natives = internalBinding("builtins").natives as Record<string, string>;
		const { compileFunction } = internalBinding("builtins") as { compileFunction(id: string): Function };
		const internals = new Map<string, unknown>(), load = platformInternals();
		// The platform's says that there is a permission model (disarm.ts). The program's own, if it asks for one, is nodemods.ts's.
		internals.set("internal/process/permission", { isEnabled: () => false, has: () => true, drop() {}, availableFlags: () => [] });
		/** What Node itself does, which has V8's code for its lib/ at hand: a new function at each call. */
		const compile = (code: string, params: string[], filename: string): Function => {
			const id = filename.slice("node:".length);
			if (code !== natives[id]) return vm.compileFunction(code, params, { filename });
			const fn = compileFunction(id);
			// These take other parameters than a module does.
			return id.startsWith("internal/main/") || id.startsWith("internal/bootstrap/") ? (_exports: unknown, require: unknown, _module: unknown, ...rest: unknown[]) => fn(rest[0], require, rest[1], rest[2]) : fn;
		};
		return {
			source: (id) => natives[id]!,
			require: (id) => {
				if (!id.startsWith("internal/")) return host.builtin(`node:${id}`);
				if (!internals.has(id)) internals.set(id, load(id));
				return internals.get(id);
			},
			internalBinding,
			primordials,
			compile(code, params, filename) {
				const fn = ahead.get(filename);
				ahead.delete(filename);
				return fn ?? compile(code, params, filename);
			},
			ahead: (code, params, filename) => void ahead.set(filename, compile(code, params, filename)),
		};
	} catch {
		return undefined; // without --expose-internals: the runtime uses its own modules
	}
}
const nodeLib = loadNodeLib();

// A worker the program started (workers.ts) is booted by its workerData, and talks to the host over a channel of its own.
const boot = (workerData as any)?.__nodecompat as WorkerBoot | undefined;
// (Not before the platform is done with starting this thread: this file is loaded by its --require.)
if (boot) process.nextTick(start, asPort(boot.hostPort as any), boot.init);
else {
	// While it waits for its program, a step at a time, so that one that comes meanwhile does not wait.
	const steps = nodeLib ? compileAhead(nodeLib) : [];
	let next: NodeJS.Immediate | undefined;
	const step = () => {
		steps.shift()?.();
		next = steps.length ? setImmediate(step) : undefined;
	};
	next = setImmediate(step);
	port.once("message", (init: InitMessage) => {
		clearImmediate(next);
		start(asPort(port), init);
	});
}

function start(p: Port, init: InitMessage): void {
	// Those of the platform's `internal/test/binding`, and of the empty script that the worker was started with.
	for (const name of ["internalBinding", "primordials", "module", "exports", "require", "__filename", "__dirname"]) delete (globalThis as any)[name];
	host.ownNames(`${init.scope}`);
	run(
		p,
		init,
		{
			nodeLib,
			// getBuiltinModule does not go through the ESM hooks (which would answer with the guest's own fs, os, ...).
			require: (n) => host.builtin(`node:${n}`),
			compile: (code, params, filename) => vm.compileFunction(code, params, { filename, importModuleDynamically: defaultLoader }),
			runScript: (code, filename) => new vm.Script(code, { filename, importModuleDynamically: defaultLoader }).runInThisContext(),
			registerHooks(h) {
				hooked = true;
				registerHooks({
					resolve: (s: any, c: any, next: any) => h.resolve(s, c, next),
					load: (u: any, c: any, next: any) => h.load(u, c, next),
				} as any);
			},
			importEsm: (url) => import(url),
			requireEsm: (file) => require(file),
			process: real,
			engine: {
				heapLimit: () => host.builtin("node:v8").getHeapStatistics().heap_size_limit / 2 ** 20,
				gc: host.gc,
				exposeGc: host.exposeGc,
			},
			// This thread's own: Node gives each worker a copy, or shares its parent's.
			env(vars, worker) {
				const env = real.env as Record<string, string>;
				if (!worker) for (const k of Object.keys(env)) delete env[k];
				return Object.assign(env, vars);
			},
			onWarning: (cb) => void (takeWarning = cb as typeof process.emitWarning),
			version: real.version,
			versions: real.versions as Record<string, string>,
			threads: host,
		},
	);
}
