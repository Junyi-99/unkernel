// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// internalBinding("inspector") and ("profiler") for Node's lib/ on the guest
// (modules/inspector.ts), and what Node does with them when a program starts
// and ends: --inspect*, --cpu-prof, --heap-prof and NODE_V8_COVERAGE
// (src/inspector_agent.cc, src/inspector_profiler.cc).
//
// The V8 inspector itself is the platform's: the program is a worker of its,
// and a Connection made there is one with that worker. What would reach the
// host is not: the port is the guest's (inspect-host.ts), the profiles are
// files of the guest, and `require` in a debugger's console is the program's.

import { refusal } from "./inspect-filter.ts";
import type { ModuleDeps } from "./nodemods.ts";

interface NativeConnection {
	dispatch(message: string): void;
	disconnect(): void;
}

/** The runtime's directory: its scripts read as Node's internal ones do, not as files of the host. */
const OWN = new URL("./", import.meta.url).href;
/** Of one answer of the host's to a call that waits. */
const ANSWER = 4096;

export interface InspectorBinding {
	binding: Record<string, any>;
	profiler: Record<string, any>;
	/** process._debugEnd() */
	end(): void;
	/** Before the program's first module. */
	start(): void;
	/** After its `exit` event, or before a signal of its own ends it. */
	finish(): void;
}

/** The options (and a variable) that make a program start with start(). */
export const wanted = (given: (name: string) => any, env: Record<string, string | undefined>): boolean =>
	!!(given("--inspect") || given("--inspect-brk-node") || given("--cpu-prof") || given("--heap-prof") || env.NODE_V8_COVERAGE);

/** What the program's `process` has for its inspector. */
export function inspectorProcess(process: any, d: { option(name: string): any; load(): InspectorBinding; kill(pid: number, signal: string): void }): void {
	let debugPort: number | undefined;
	Object.defineProperty(process, "debugPort", {
		configurable: true, enumerable: true,
		get: () => (debugPort ??= (d.option("--inspect-port") as { port: number }).port),
		set(v: unknown) {
			const n = Number(v) | 0;
			if (n !== 0 && (n < 1024 || n > 65535)) throw Object.assign(new RangeError("process.debugPort must be 0 or in range 1024 to 65535"), { code: "ERR_OUT_OF_RANGE" });
			debugPort = n;
		},
	});
	Object.assign(process, {
		_debugEnd: () => d.load().end(),
		_debugProcess: (pid: number) => d.kill(pid, "SIGUSR1"),
	});
}

export function createInspectorBinding(d: ModuleDeps, require: (id: string) => any): InspectorBinding {
	const native = d.lib.internalBinding("inspector") as Record<string, any>;
	const { process, port } = d;
	let url: string | undefined;
	let next = 1;

	/** Ask the host, and wait: an answer comes while this thread is blocked. */
	const ask = (op: string, more: object): any => {
		const sab = new SharedArrayBuffer(8 + ANSWER), ctl = new Int32Array(sab, 0, 2);
		port.post({ t: "inspect", op, version: process.version, ...more, sab });
		Atomics.wait(ctl, 0, 0);
		return JSON.parse(new TextDecoder().decode(new Uint8Array(sab, 8, ctl[1]).slice()));
	};

	let prepared = false;
	/** Before anybody can ask the engine: the console's `require` that the platform put there is the host's. */
	const prepare = () => {
		if (prepared) return;
		prepared = true;
		native.setConsoleExtensionInstaller((api: any) => require("internal/util/inspector").installConsoleExtensions(api));
	};

	class Connection {
		#native: NativeConnection;
		#cb: (message: string) => void;
		/** `own`: the runtime's, for a profile. */
		constructor(cb: (message: string) => void, own = false) {
			if (!own) d.permission?.check("inspector");
			prepare();
			this.#cb = cb;
			this.#native = new native.Connection((m: string) => cb(m.replaceAll(OWN, "node:nodecompat/")));
		}
		dispatch(message: string) {
			const no = refusal(message);
			if (no === undefined) this.#native.dispatch(message);
			else this.#cb(no);
		}
		disconnect() { this.#native.disconnect(); }
	}

	/** A worker thread's session with the program's main thread, by way of the host. */
	const linked = new Map<number, (m: string) => void>();
	class MainThreadConnection {
		#id = next++;
		constructor(cb: (message: string) => void) {
			d.permission?.check("inspector");
			if (!linked.size) d.hold(1);
			linked.set(this.#id, cb);
			port.post({ t: "inspect", op: "connect", id: this.#id, version: process.version });
		}
		dispatch(message: string) { port.post({ t: "inspect", op: "dispatch", id: this.#id, message }); }
		disconnect() {
			if (!linked.delete(this.#id)) return;
			if (!linked.size) d.hold(-1);
			port.post({ t: "inspect", op: "disconnect", id: this.#id });
		}
	}
	port.onMessage((m) => { if (m.t === "inspect" && m.message) linked.get(m.id)?.(m.message); });

	function open(number?: number, host?: string): void {
		d.permission?.check("inspector");
		prepare();
		const inspect = d.option("--inspect-port") as { host: string; port: number };
		const script = process.argv[1] as string | undefined;
		const r = ask("open", {
			port: number ?? process.debugPort, host: host || inspect.host || "127.0.0.1",
			title: script === undefined ? `node[${process.pid}]` : script.startsWith(`${d.cwd()}/`) ? script.slice(d.cwd().length + 1) : script,
			file: script === undefined ? "file://" : require("internal/url").pathToFileURL(script).href,
			publish: String(d.option("--inspect-publish-uid") || "stderr,http").split(","),
		});
		url = r.url;
		if (r.port !== undefined) process.debugPort = r.port < 1024 ? process.debugPort : r.port;
	}
	const end = () => {
		if (url === undefined) return;
		url = undefined;
		ask("close", {});
	};

	let keep: NativeConnection | undefined;
	/** Block until a debugger says Runtime.runIfWaitingForDebugger; sessions are served meanwhile. */
	const waitForDebugger = (): boolean => {
		if (url === undefined) return false;
		// The engine waits only for one that has had a session.
		keep ??= new native.Connection(() => {});
		return native.waitForDebugger();
	};

	// -- profiles -----------------------------------------------------------------
	const path = require("path").posix as typeof import("node:path").posix;
	/** Run one command of the protocol in this thread; those used here answer at once. */
	const session = () => {
		let answer: any;
		const c = new Connection((m) => {
			const parsed = JSON.parse(m);
			if (parsed.id) answer = parsed;
		}, true);
		return (method: string, params?: object): any => {
			c.dispatch(JSON.stringify({ id: 1, method, params }));
			const { result } = answer ?? {};
			answer = undefined;
			return result;
		};
	};
	const save = (dir: string, name: string, text: string, what: string) => {
		const fs = d.builtin("fs") as typeof import("node:fs");
		try {
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(path.join(dir, name), text);
		} catch (e) {
			process._rawDebug(`${process.execPath}: Failed to write ${what} ${path.join(dir, name)}: ${(e as Error).message}`);
		}
	};
	const { threadId, isMainThread } = d.builtin("worker_threads") as { threadId: number; isMainThread: boolean };
	let seq = 0;
	/** DiagnosticFilename of src/node_report.cc. */
	const nameFor = (prefix: string, ext: string): string => {
		const t = new Date(), two = (n: number) => String(n).padStart(2, "0");
		return `${prefix}.${t.getFullYear()}${two(t.getMonth() + 1)}${two(t.getDate())}.${two(t.getHours())}${two(t.getMinutes())}${two(t.getSeconds())}.${process.pid}.${threadId}.${String(++seq).padStart(3, "0")}.${ext}`;
	};
	const cwd = d.cwd();
	const place = (flag: string, prefix: string, ext: string): [string, string] => [
		path.resolve(cwd, d.option(`${flag}-dir`) || d.option("--diagnostic-dir") || cwd),
		String(d.option(`${flag}-name`) || nameFor(prefix, ext)).replaceAll("${pid}", String(process.pid)),
	];
	/** What writes a file when the program ends. */
	const running = new Set<() => void>();

	let coverageDir: string | undefined, sourceMaps: (() => unknown) | undefined;
	let coverage: ReturnType<typeof session> | undefined;
	const takeCoverage = () => {
		const r = coverage?.("Profiler.takePreciseCoverage");
		if (!r || coverageDir === undefined) return;
		// The runtime is not the program's.
		r.result = r.result.filter((s: { url: string }) => !s.url.startsWith("node:nodecompat/"));
		const maps = sourceMaps?.();
		if (maps !== undefined) r["source-map-cache"] = maps;
		save(coverageDir, `coverage-${process.pid}-${Date.now()}-${threadId}.json`, JSON.stringify(r), "coverage");
	};
	/** Collect it, from now until the program ends, or endCoverage(). */
	const startCoverage = () => {
		if (coverage) return;
		coverage = session();
		coverage("Profiler.enable");
		coverage("Profiler.startPreciseCoverage", { callCount: true, detailed: true });
		running.add(endCoverage);
	};
	/** The last file: none is written after it. */
	const endCoverage = () => {
		if (!running.delete(endCoverage)) return;
		takeCoverage();
	};
	const profiler = {
		setCoverageDirectory(dir: string) { coverageDir = dir; },
		setSourceMapCacheGetter(fn: () => unknown) { sourceMaps = fn; },
		startCoverage, endCoverage, takeCoverage,
		/** v8.stopCoverage(): there is nothing to take after it. */
		stopCoverage() { coverage?.("Profiler.stopPreciseCoverage"); },
	};

	return {
		binding: {
			...native,
			Connection, MainThreadConnection, open, waitForDebugger,
			url: () => url,
			isEnabled: () => url !== undefined,
			setConsoleExtensionInstaller() {},
		},
		profiler, end,
		start() {
			if (d.option("--cpu-prof")) {
				const post = session();
				post("Profiler.enable");
				post("Profiler.setSamplingInterval", { interval: d.option("--cpu-prof-interval") });
				post("Profiler.start");
				running.add(() => save(...place("--cpu-prof", "CPU", "cpuprofile"), JSON.stringify(post("Profiler.stop").profile), "CPU profile"));
			}
			if (d.option("--heap-prof")) {
				const post = session();
				post("HeapProfiler.enable");
				post("HeapProfiler.startSampling", { samplingInterval: d.option("--heap-prof-interval") });
				running.add(() => save(...place("--heap-prof", "Heap", "heapprofile"), JSON.stringify(post("HeapProfiler.stopSampling").profile), "heap profile"));
			}
			if (process.env.NODE_V8_COVERAGE && !d.option("--experimental-test-coverage")) {
				// setupCoverageHooks() of Node's internal/util; children get the whole path, wherever they run.
				profiler.setCoverageDirectory((process.env.NODE_V8_COVERAGE = path.resolve(cwd, process.env.NODE_V8_COVERAGE)));
				profiler.setSourceMapCacheGetter(require("internal/source_map/source_map_cache").sourceMapCacheToObject);
				startCoverage();
			}
			if (d.option("--inspect") && isMainThread) {
				open();
				if (d.option("--inspect-brk") || d.option("--inspect-wait") || d.option("--inspect-brk-node")) waitForDebugger();
			}
		},
		finish() {
			for (const write of running) {
				write();
				running.delete(write);
			}
			keep?.disconnect();
			keep = undefined;
		},
	};
}
