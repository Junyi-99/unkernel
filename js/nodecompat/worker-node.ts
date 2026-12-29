// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The worker for Node (and Node-like hosts): runs runtime.ts with Node's own
// modules for what does not touch the guest (path, events, stream, util,
// buffer, crypto, zlib, ...).

import { CHILD_COMPILED } from "./nodechild.ts";
import { FS_COMPILED } from "./nodefs.ts";
import { LIB_HTTP, type NodeLib } from "./nodelib.ts";
import { run, type InitMessage, type Port } from "./runtime.ts";
import type { MessagePort } from "node:worker_threads";
import type { WorkerBoot } from "./workers.ts";

// No static import of a node: builtin here (also not of node:module, node:process, node:vm or node:worker_threads):
// the ESM engine caches builtins by URL, and one loaded here would be the platform's own for the guest's `import` too.
// The runtime replaces the global `process` by the guest's: keep the real one.
const real = process;
const { createRequire, registerHooks } = process.getBuiltinModule("node:module");
const vm = process.getBuiltinModule("node:vm");
const { parentPort, receiveMessageOnPort, workerData } = process.getBuiltinModule("node:worker_threads");
const entryUrl = new URL(import.meta.url);
const port = parentPort!;
// Using the constant makes Node warn (on the host's stderr, not the guest's) that it is experimental.
const emitWarning = process.emitWarning;
/** Where the program's process takes them (runtime.ts). */
let takeWarning: typeof process.emitWarning | undefined;
process.emitWarning = function (this: unknown, w: any, ...rest: any[]) {
	if (typeof w === "string" && (w.includes("USE_MAIN_CONTEXT_DEFAULT_LOADER") || w.includes("internal testing only"))) return;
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
// --expose-internals. Loaded here, before the runtime registers its ESM hooks, which would take these
// requires for the guest's.
/** While the platform loads something for itself: the hooks, which answer with the guest's modules, stand aside. */
let forPlatform = false;
function platformRequire(id: string): unknown {
	const was = forPlatform;
	forPlatform = true;
	try {
		return require(id);
	} finally {
		forPlatform = was;
	}
}

function loadNodeLib(): NodeLib | undefined {
	try {
		const { internalBinding, primordials } = require("internal/test/binding");
		const natives = internalBinding("builtins").natives as Record<string, string>;
		const internals = new Map<string, unknown>();
		for (const id of [...LIB_HTTP, ...Object.keys(natives).filter((n) => FS_COMPILED.test(n) || CHILD_COMPILED.test(n))]) {
			for (const [, name] of natives[id]!.matchAll(/require\('(internal\/[^']+)'\)/g)) {
				// internal/blob would read the platform's files: nodefs.ts has its own.
				if (/^internal\/(deps\/(?!minimatch)|blob$)/.test(name!) || FS_COMPILED.test(name!) || CHILD_COMPILED.test(name!) || internals.has(name!)) continue;
				try {
					internals.set(name!, require(name!));
				} catch { /* one behind a flag of Node's: what needs it fails when it does */ }
			}
		}
		// child_process checks its cwd with the platform's own (it only validates).
		try {
			internals.set("internal/fs/utils", require("internal/fs/utils"));
		} catch { /* as above */ }
		return {
			source: (id) => natives[id]!,
			require: (id) => {
				if (!id.startsWith("internal/")) return real.getBuiltinModule(`node:${id}` as "node:fs");
				// Those of modules few programs use (nodemods.ts) are loaded when asked for.
				if (!internals.has(id)) internals.set(id, platformRequire(id));
				return internals.get(id);
			},
			internalBinding,
			primordials,
			compile: (code, params, filename) => vm.compileFunction(code, params, { filename }),
		};
	} catch {
		return undefined; // without --expose-internals: the runtime uses its own modules
	}
}
const nodeLib = loadNodeLib();

// A worker the program started (workers.ts) is booted by its workerData, and talks to the host over a channel of its own.
const boot = (workerData as any)?.__nodecompat as WorkerBoot | undefined;
if (boot) start(asPort(boot.hostPort as any), boot.init);
else port.once("message", (init: InitMessage) => start(asPort(port), init));

function start(p: Port, init: InitMessage): void {
	run(
		p,
		init,
		{
			nodeLib,
			// getBuiltinModule does not go through the ESM hooks (which would answer with the guest's own fs, os, ...).
			require: (n) => real.getBuiltinModule(`node:${n}` as "node:fs"),
			compile: (code, params, filename) => vm.compileFunction(code, params, { filename, importModuleDynamically: defaultLoader }),
			runScript: (code, filename) => new vm.Script(code, { filename, importModuleDynamically: defaultLoader }).runInThisContext(),
			registerHooks: (h) => void registerHooks({
				resolve: (s: any, c: any, next: any) => (forPlatform ? next(s, c) : h.resolve(s, c, next)),
				load: (u: any, c: any, next: any) => (forPlatform ? next(u, c) : h.load(u, c, next)),
			} as any),
			importEsm: (url) => import(url),
			requireEsm: (file) => require(file),
			process: real,
			engine: {
				isOption(name) {
					// Only V8's own help knows. It is asked for an option Node has none of, which is rare.
					const help: string = real.getBuiltinModule("node:child_process").spawnSync(real.execPath, ["--v8-options"], { encoding: "utf8", env: {}, maxBuffer: 1 << 24 }).stdout ?? "";
					return !help.includes("\n  --expose-gc ") || help.includes(`\n  ${name} `) || (name.startsWith("--no") && help.includes(`\n  --${name.slice(4)} `));
				},
				heapLimit: () => real.getBuiltinModule("node:v8").getHeapStatistics().heap_size_limit / 2 ** 20,
				gc() {
					const v8 = real.getBuiltinModule("node:v8");
					v8.setFlagsFromString("--expose-gc");
					const gc = vm.runInNewContext("gc");
					v8.setFlagsFromString("--no-expose-gc");
					return gc;
				},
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
			workerEntry: entryUrl,
		},
	);
}
