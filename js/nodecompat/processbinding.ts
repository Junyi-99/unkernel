// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The program's `process` and node:os as Node's own lib/ makes them
// (internal/process/per_thread, internal/process/signal,
// internal/process/execution, the two files of internal/bootstrap/switches for
// a main thread, os): here is what those get from C++, internalBinding
// 'process_methods', 'credentials', 'signal_wrap' and 'os', on the guest's
// process that stands for the program (kwcmd.c, FSREQ ops 60 to 68).
//
// What belongs to the engine that runs the program (time, memory, the
// processors) is the platform's: the program's JavaScript runs there.

import { Args, OP } from "./protocol.ts";
import type { Answer, Bridge } from "./guestfs.ts";
import type { NodeLib } from "./nodelib.ts";
import type { Scope } from "./permission.ts";
import type { InitMessage } from "./runtime.ts";
import { ERRNAMES, EV, FSOP, i32, SIGNALS, u32, type ChanHandler, type Svc } from "./svc.ts";
import { guestInterfaces } from "./udpbinding.ts";

/** kwcmd.c's do_fs() has the arguments. */
export const PROCOP = { TTY: 31, FDTYPE: 41, IDS: 60, UNAME: 61, CREDS: 62, PRIORITY: 63, TITLE: 64, EXECVE: 65, SIGNAL: 66, STDIN: 67, OUT: 68 } as const;
/** CREDS' first argument. */
const CRED = { umask: 0, setuid: 1, seteuid: 2, setgid: 3, setegid: 4, setgroups: 5 } as const;
const E = { EIO: 5, EINVAL: 22 };
const SIGKILL = 9, SIGSTOP = 19, SIGWINCH = 28;

export interface ProcessDeps {
	lib: NodeLib;
	init: InitMessage;
	/** The program's process, and the platform's. */
	process: any;
	real: NodeJS.Process;
	bridge: Bridge;
	svc(): Svc;
	/** The guest's fs. */
	fs(): typeof import("node:fs");
	/** An internal module of Node's lib/ compiled here (nodemods.ts). */
	internal(id: string): any;
	/** The working directory of the guest's process, as it was last told. */
	cwd(): string;
	setCwd(dir: string): void;
	/** Throws where --permission refuses this. */
	allow(scope: Scope, resource: string): void;
	/** Text for the process's stderr, past the program's stream. */
	writeErr(text: string): void;
	/** End with this code: the 'exit' event is over. */
	quit(code: number): void;
	/** An option of Node's, as the program was started with it (options.ts). */
	option(name: string): any;
	/** Keep the program running (+1), or no longer (-1). */
	hold(d: number): void;
	/** The operations that wait for the guest's answer (getActiveResourcesInfo). */
	waiting(): Iterable<number>;
}

/** What keeps the program running, as a handle of libuv's does. */
export interface Handle {
	/** Its name in getActiveResourcesInfo(). */
	readonly resource: string;
	/** What _getActiveHandles() gives for it. */
	readonly owner: unknown;
	hasRef(): boolean;
}

/** An errno of the guest's as the platform's libuv has it: Node's errors are made with the platform's names for them. */
export function uvErrno(lib: NodeLib): (errno: number) => number {
	const uv = lib.internalBinding("uv") as Record<string, number>;
	return (errno) => {
		const name = ERRNAMES[errno]?.[0];
		return (name && uv[`UV_${name}`]) || -errno || 0;
	};
}

export type ProcessBindings = ReturnType<typeof createProcessBindings>;

export function createProcessBindings(d: ProcessDeps) {
	const { lib, init, process, bridge } = d;
	const uv = uvErrno(lib);
	const call = (op: number, a = new Args()): Answer => bridge.sync(op, a.done());
	const started = performance.now();

	/** node::ErrnoException(): of C++ that does not go through libuv. */
	const errnoException = (errno: number, syscall: string, path?: string): Error => {
		const [code, description] = ERRNAMES[errno] ?? [`E${errno}`, "unknown error"];
		const message = `${code}, ${description[0]!.toUpperCase()}${description.slice(1)}${path === undefined ? "" : ` '${path}'`}`;
		return Object.assign(new Error(message), { errno, code, ...path === undefined ? {} : { path }, syscall });
	};
	/** env->ThrowUVException() */
	const uvException = (errno: number, syscall: string, path?: string, dest?: string): Error => {
		const { UVException } = lib.require("internal/errors") as any;
		return new UVException({ errno: uv(errno), syscall, path, dest });
	};

	// -- users and groups ----------------------------------------------------------------
	interface Ids { ppid: number; uid: number; euid: number; gid: number; egid: number; umask: number; groups: number[] }
	const ids = (): Ids => {
		const { errno, data } = call(PROCOP.IDS);
		if (errno) throw uvException(errno, "getgroups");
		const [ppid, uid, euid, gid, egid, umask, ...groups] = Array.from({ length: data.length / 4 }, (_, i) => u32(data, 4 * i)) as [number, number, number, number, number, number, ...number[]];
		return { ppid, uid, euid, gid, egid, umask, groups };
	};
	/** They were changed: what the process was started with holds no more. */
	let changed = false;
	const creds = (what: keyof typeof CRED, values: number[]): Answer => {
		const a = new Args().u32(CRED[what]).u32(values.length);
		for (const v of values) a.u32(v);
		return call(PROCOP.CREDS, a);
	};
	/** The lines of /etc/passwd or /etc/group, split. */
	const entries = (file: string): string[][] => {
		try {
			return d.fs().readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => line.split(":"));
		} catch {
			return [];
		}
	};
	const idOf = (file: string, v: number | string): number | undefined => {
		if (typeof v === "number") return v;
		const id = entries(file).find(([name]) => name === v)?.[2];
		return id === undefined ? undefined : Number(id);
	};
	const USERS = "/etc/passwd", GROUPS = "/etc/group";
	/** 0: done, 1: there is no such user or group. */
	const setter = (what: "setuid" | "seteuid" | "setgid" | "setegid") => (v: number | string): number => {
		const id = idOf(what.endsWith("uid") ? USERS : GROUPS, v);
		if (id === undefined) return 1;
		const { errno } = creds(what, [id]);
		if (errno) throw errnoException(errno, what);
		changed = true;
		return 0;
	};
	const setgroups = (groups: number[], syscall: string): void => {
		const { errno } = creds("setgroups", groups);
		if (errno) throw errnoException(errno, syscall);
	};
	const credentials = {
		safeGetenv: (name: string) => process.env[name],
		getTempDir(): string | undefined {
			const { TMPDIR, TMP, TEMP } = process.env;
			const dir = TMPDIR ?? TMP ?? TEMP;
			return dir?.length > 1 && dir.endsWith("/") ? dir.slice(0, -1) : dir;
		},
		implementsPosixCredentials: true,
		getuid: () => (changed ? ids().uid : init.uid),
		geteuid: () => ids().euid,
		getgid: () => (changed ? ids().gid : init.gid),
		getegid: () => ids().egid,
		getgroups(): number[] {
			const { groups, egid } = ids();
			return groups.includes(egid) ? groups : [...groups, egid];
		},
		setuid: setter("setuid"), seteuid: setter("seteuid"), setgid: setter("setgid"), setegid: setter("setegid"),
		/** 0: done, or which one (from 1) is not there. */
		setgroups(groups: Array<number | string>): number {
			const all = groups.map((g) => idOf(GROUPS, g));
			const unknown = all.indexOf(undefined);
			if (unknown >= 0) return unknown + 1;
			setgroups(all as number[], "setgroups");
			return 0;
		},
		/** 0: done, 1: there is no such user, 2: no such group. */
		initgroups(user: number | string, extra: number | string): number {
			// (As C++, which does not look for a name.)
			const name = typeof user === "string" ? user : entries(USERS).find((e) => Number(e[2]) === user)?.[0];
			if (name === undefined) return 1;
			const gid = idOf(GROUPS, extra);
			if (gid === undefined) return 2;
			setgroups([...new Set([gid, ...entries(GROUPS).filter((e) => e[3]?.split(",").includes(name)).map((e) => Number(e[2]))])], "initgroups");
			return 0;
		},
	};

	// -- the process ---------------------------------------------------------------------
	const native = lib.internalBinding("process_methods") as any;
	/** Of the engine's: called on the platform's own binding, which their fast versions look for. */
	const engines = Object.fromEntries(["hrtime", "hrtimeBigInt", "cpuUsage", "threadCpuUsage", "resourceUsage", "memoryUsage", "rss", "constrainedMemory", "availableMemory"]
		.map((name) => [name, (...a: unknown[]) => native[name](...a)]));
	/** What the program keeps running with, by libuv's handles: this file's, and stdio.ts's. */
	const handles = new Set<Handle>();
	/** The runtime's own message port, which the platform also counts. */
	const RUNTIMES = "MessagePort";
	/** The file system's, but for those a sync call does. */
	const FS_OPS = new Set<number>(Object.values(OP));
	const requests = (): string[] => [...d.waiting()].flatMap((op) => (FS_OPS.has(op) ? "FSReqCallback" : op === FSOP.LOOKUP ? "GetAddrInfoReqWrap" : []));
	let moved = false;
	const active = () => [...handles].filter((h) => h.hasRef());

	const process_methods = {
		...engines,
		hrtimeBuffer: native.hrtimeBuffer,
		uptime: () => (performance.now() - started) / 1000,
		_getActiveRequests: () => requests().map((name) => ({ [name]: true })),
		_getActiveHandles: () => active().map((h) => h.owner),
		getActiveResourcesInfo(): string[] {
			const theirs: string[] = native.getActiveResourcesInfo();
			const mine = theirs.indexOf(RUNTIMES);
			if (mine >= 0) theirs.splice(mine, 1);
			return [...requests(), ...active().map((h) => h.resource), ...theirs];
		},
		_kill: (pid: number, sig: number) => uv(d.svc().kill(pid, sig)),
		_rawDebug: (text: string) => d.writeErr(`${text}\n`),
		_debugProcess(pid: number): void {
			const errno = d.svc().kill(pid, SIGNALS.SIGUSR1!);
			if (errno) throw errnoException(errno, "kill");
		},
		_debugEnd() {},
		abort(): void {
			d.svc().kill(init.pid, SIGNALS.SIGABRT!);
			d.quit(134);
		},
		causeSegfault(): void {
			d.svc().kill(init.pid, SIGNALS.SIGSEGV!);
			d.quit(139);
		},
		cwd(): string {
			// As it was started; "/" is also what a guest says that has none.
			if (!moved && d.cwd() !== "/") return d.cwd();
			const { errno, data } = call(OP.REALPATH, new Args().str("."));
			if (errno) {
				throw Object.assign(uvException(errno, "uv_cwd"), {
					message: `${ERRNAMES[errno]?.[0]}: process.cwd failed with error ${ERRNAMES[errno]?.[1]}, the current working directory was likely removed without changing the working directory, uv_cwd`,
				});
			}
			const dir = new TextDecoder().decode(data);
			d.setCwd(dir);
			return dir;
		},
		chdir(dir: string): void {
			d.allow("fs.read", dir);
			// In the guest process too: relative paths of fs are resolved there.
			const { errno } = call(OP.CHDIR, new Args().str(dir));
			if (errno) throw uvException(errno, "chdir", d.cwd(), dir);
			moved = true;
			const { errno: gone, data } = call(OP.REALPATH, new Args().str("."));
			if (!gone) d.setCwd(new TextDecoder().decode(data));
		},
		umask(mask?: number): number {
			return mask === undefined ? ids().umask : u32(creds("umask", [mask & 0o777]).data);
		},
		dlopen(_module: unknown, file: string): never {
			d.allow("addon", file);
			throw Object.assign(new Error(`Native addons cannot run on the host's engine: ${file}`), { code: "ERR_DLOPEN_FAILED" });
		},
		reallyExit: (code: number) => d.quit(code),
		/** `env`: KEY=VALUE each. Only a failure returns. */
		execve(file: string, argv: string[], env: string[]): void {
			d.allow("child", file);
			const a = new Args().str(file).u32(argv.length);
			for (const v of argv) a.str(v);
			a.u32(env.length);
			for (const v of env) a.str(v);
			const { errno } = call(PROCOP.EXECVE, a);
			// The connection ended: that process is another program now, and the host ends this worker.
			if (errno === E.EIO) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
			// As C++, which has closed files by then and cannot go on.
			d.writeErr(`process.execve failed with error code ${ERRNAMES[errno]?.[0] ?? errno}\n${new Error().stack!.split("\n").slice(1).join("\n")}\n`);
			process_methods.abort();
		},
		loadEnvFile(file = ".env"): void {
			let text: string;
			try {
				text = d.fs().readFileSync(file, "utf8");
			} catch (e) {
				throw (e as NodeJS.ErrnoException).code === "ENOENT" ? uvException(2, "open", file) : e;
			}
			const vars = (lib.require("util") as typeof import("node:util")).parseEnv(text);
			for (const [k, v] of Object.entries(vars)) if (process.env[k] === undefined) process.env[k] = v;
		},
	};

	// -- signals -------------------------------------------------------------------------
	/** uv_signal_t. */
	class Signal implements ChanHandler {
		onsignal: ((signo: number) => void) | undefined;
		readonly resource = "SignalWrap";
		get owner(): unknown { return this; }
		#id = 0;
		#ref = true;
		#held = false;
		#hold(): void {
			const on = this.#ref && !!this.#id;
			if (on !== this.#held) d.hold(on ? 1 : -1);
			this.#held = on;
		}
		start(signo: number): number {
			if (this.#id) return 0;
			if (signo === SIGKILL || signo === SIGSTOP) return uv(E.EINVAL);
			const svc = d.svc();
			this.#id = svc.alloc(this);
			// Not waited for: nothing else can go wrong with it, and what the program does next comes after it.
			void bridge.async(PROCOP.SIGNAL, new Args().u32(this.#id).u32(signo).done());
			// Asked for this one, the guest also tells a terminal's new size.
			if (signo === SIGWINCH) void bridge.async(PROCOP.TTY, new Args().u32(2).done());
			handles.add(this);
			this.#hold();
			return 0;
		}
		stop(): number {
			if (this.#id) d.svc().free(this.#id);
			this.#id = 0;
			handles.delete(this);
			this.#hold();
			return 0;
		}
		close(cb?: () => void): void {
			this.stop();
			if (cb) d.real.nextTick(cb);
		}
		ref(): void {
			this.#ref = true;
			this.#hold();
		}
		unref(): void {
			this.#ref = false;
			this.#hold();
		}
		hasRef(): boolean { return this.#ref; }
		getAsyncId(): number { return 0; }
		event(kind: number, p: Uint8Array): void {
			if (kind === EV.DATA) this.onsignal?.(p[1]!);
		}
	}

	// -- os ------------------------------------------------------------------------------
	/** How the functions of this binding fail: the reason goes to `ctx`, and they give nothing. */
	const fail = (ctx: any, errno: number, syscall: string): undefined => {
		const [code, message] = ERRNAMES[errno] ?? [`E${errno}`, "unknown error"];
		Object.assign(ctx, { errno: uv(errno), code, message, syscall });
	};
	const text = (file: string) => d.fs().readFileSync(file, "utf8");
	const memory = (what: string) => 1024 * Number(new RegExp(`^${what}:\\s*(\\d+)`, "m").exec(text("/proc/meminfo"))?.[1] ?? 0);
	const uname = (): string[] => new TextDecoder().decode(call(PROCOP.UNAME).data).split("\0");
	const passwd = (uid: number) => entries(USERS).find((e) => Number(e[2]) === uid);
	const ENOENT = 2;
	const os = () => {
		const theirs = lib.internalBinding("os") as any;
		return {
			getHostname: () => uname()[4],
			getOSInformation: () => uname().slice(0, 4),
			getHomeDirectory(ctx: unknown): string | undefined {
				return process.env.HOME ?? passwd(credentials.geteuid())?.[5] ?? fail(ctx, ENOENT, "uv_os_homedir");
			},
			getUserInfo(options: { encoding?: string } | null, ctx: unknown): unknown {
				const encoding = options?.encoding;
				const e = passwd(credentials.geteuid());
				if (!e) return fail(ctx, ENOENT, "uv_os_get_passwd");
				const { Buffer: Buf } = lib.require("buffer") as typeof import("node:buffer");
				const as = (s: string) => (encoding === "buffer" ? Buf.from(s) : encoding && Buf.isEncoding(encoding) ? Buf.from(s).toString(encoding) : s);
				return Object.assign(Object.create(null), { uid: Number(e[2]), gid: Number(e[3]), username: as(e[0]!), homedir: as(e[5] ?? ""), shell: e[6] ? as(e[6]) : null });
			},
			getLoadAvg: (to: Float64Array) => to.set(text("/proc/loadavg").split(" ", 3).map(Number)),
			getUptime: () => Number(text("/proc/uptime").split(" ", 1)[0]),
			getTotalMem: () => memory("MemTotal"),
			getFreeMem: () => memory("MemAvailable"),
			getInterfaceAddresses(): unknown[] {
				return Object.entries(guestInterfaces(bridge)).flatMap(([name, all]) => all!.flatMap((a) => [name, a.address, a.netmask, a.family, a.mac, a.internal, (a as { scopeid?: number }).scopeid ?? -1]));
			},
			getPriority(pid: number, ctx: unknown): number | undefined {
				const { errno, data } = call(PROCOP.PRIORITY, new Args().u32(0).u32(pid).u32(0));
				return errno ? fail(ctx, errno, "uv_os_getpriority") : i32(data);
			},
			setPriority(pid: number, priority: number, ctx: unknown): number {
				const { errno } = call(PROCOP.PRIORITY, new Args().u32(1).u32(pid).u32(priority));
				if (errno) fail(ctx, errno, "uv_os_setpriority");
				return uv(errno);
			},
			isBigEndian: false,
			// The program runs on these.
			getCPUs: () => theirs.getCPUs(),
			getAvailableParallelism: () => theirs.getAvailableParallelism(),
		};
	};

	/** The settings of process.report are the program's; a report itself would be about the host's process, and in its files. */
	const report = () => {
		const settings: Record<string, unknown> = { Directory: "", Filename: "", Compact: false, ExcludeNetwork: false, ExcludeEnv: false, Signal: "SIGUSR2" };
		const triggers: Record<string, boolean> = { FatalError: false, Signal: false, UncaughtException: false };
		const refuse = () => { throw Object.assign(new Error("process.report cannot make a report under nodecompat: it would be about the host, not the guest"), { code: "ERR_UNSUPPORTED_OPERATION" }); };
		const b: Record<string, unknown> = { writeReport: refuse, getReport: refuse };
		for (const k of Object.keys(settings)) Object.assign(b, { [`get${k}`]: () => settings[k], [`set${k}`]: (v: unknown) => (settings[k] = v) });
		for (const k of Object.keys(triggers)) Object.assign(b, { [`shouldReportOn${k}`]: () => triggers[k], [`setReportOn${k}`]: (v: boolean) => (triggers[k] = v) });
		return b;
	};

	return {
		uv, handles, ids, call, process_methods, credentials,
		binding(name: string): unknown {
			switch (name) {
				case "process_methods": return process_methods;
				case "credentials": return credentials;
				case "signal_wrap": return { Signal };
				case "os": return os();
				case "report": return report();
			}
			return undefined;
		},
	};
}

/**
 * Put on the program's process what Node's bootstrap puts there
 * (internal/bootstrap/node and the two switches of a main thread), each part
 * made when it is first used: most programs use few of them. `mainThread` runs
 * internal/bootstrap/switches/is_main_thread (stdio.ts).
 */
export function setupProcess(d: ProcessDeps, b: ProcessBindings, mainThread: () => void): void {
	const { lib, process: p, real } = d;
	const { process_methods: raw, credentials } = b;
	const { privateSymbols, constants } = lib.internalBinding("util") as any;

	/** Properties that are made together when one is read. */
	const lazily = (names: readonly string[], make: () => Record<string, unknown>): void => {
		let made: Record<string, unknown> | undefined;
		names.forEach((name) => {
			const define = (value: unknown) => void Object.defineProperty(p, name, { value, writable: true, enumerable: true, configurable: true });
			Object.defineProperty(p, name, {
				configurable: true, enumerable: true, set: define,
				get() {
					define((made ??= make())[name]);
					return p[name];
				},
			});
		});
	};
	const accessor = (name: string, get: () => unknown, set?: (v: any) => void) => Object.defineProperty(p, name, { get, set, enumerable: true, configurable: true });

	const { dlopen, uptime, _getActiveRequests, _getActiveHandles, getActiveResourcesInfo, reallyExit, _kill, constrainedMemory, availableMemory, _debugProcess, _debugEnd } = raw as any;
	const { getuid, geteuid, getgid, getegid, getgroups } = credentials;
	Object.assign(p, {
		dlopen, uptime, _getActiveRequests, _getActiveHandles, getActiveResourcesInfo, reallyExit, _kill, constrainedMemory, availableMemory, _debugProcess, _debugEnd,
		getuid, geteuid, getgid, getegid, getgroups,
		_startProfilerIdleNotifier() {}, _stopProfilerIdleNotifier() {},
		openStdin() {
			p.stdin.resume();
			return p.stdin;
		},
		release: real.release,
		_preload_modules: [],
	});
	const perThread = () => d.internal("internal/process/per_thread");
	lazily(["loadEnvFile", "_rawDebug", "cpuUsage", "threadCpuUsage", "resourceUsage", "memoryUsage", "kill", "exit", "execve"], () => perThread().wrapProcessMethods(raw));
	lazily(["ref", "unref"], perThread);
	lazily(["allowedNodeEnvironmentFlags"], () => ({ allowedNodeEnvironmentFlags: perThread().buildAllowedFlags() }));
	lazily(["abort", "umask", "chdir", "cwd", "initgroups", "setgroups", "setegid", "seteuid", "setgid", "setuid"], () => {
		// It puts them on its `process`.
		const made = {};
		run(lib, "internal/bootstrap/switches/does_own_process_state", made, (id) => d.internal(id), (name) => b.binding(name));
		return made;
	});
	lazily(["finalization"], () => ({ finalization: d.internal("internal/process/finalization").createFinalization() }));
	lazily(["report"], () => ({ report: d.internal("internal/process/report").report }));
	lazily(["_fatalException", "setUncaughtExceptionCaptureCallback", "hasUncaughtExceptionCaptureCallback"], () => {
		// A copy of its own: modules/repl.ts gives another in its place.
		const { onGlobalUncaughtException, ...rest } = run(lib, "internal/process/execution", p, d.internal, (name) => lib.internalBinding(name)) as any;
		return { _fatalException: onGlobalUncaughtException, ...rest };
	});

	accessor("ppid", () => b.ids().ppid);
	let title: string = d.option("--title") || p.argv0;
	const retitle = () => void d.bridge.async(PROCOP.TITLE, new Args().str(title).done());
	if (d.option("--title")) retitle();
	accessor("title", () => title, (v) => {
		title = String(v);
		retitle();
	});
	let debugPort = 0;
	accessor("debugPort", () => debugPort || (d.option("--inspect-port") as { port: number } | undefined)?.port || 9229, (v) => {
		const port = Number(v) || 0;
		if ((port !== 0 && port < 1024) || port > 65535) throw new RangeError("process.debugPort must be 0 or in range 1024 to 65535");
		debugPort = port;
	});

	// _exiting and exitCode, where the platform's C++ keeps them: it ends the thread with that code.
	const { kExiting, kExitCode, kHasExitCode } = constants;
	const fields = (real as any)[privateSymbols.exit_info_private_symbol] as Int32Array;
	const { validateInteger } = lib.require("internal/validators") as any;
	accessor("_exiting", () => fields[kExiting] === 1, (v) => (fields[kExiting] = v ? 1 : 0));
	delete p.exitCode;
	Object.defineProperty(p, "exitCode", {
		enumerable: true, configurable: false,
		get: () => (fields[kHasExitCode] ? fields[kExitCode] : undefined),
		set(code: unknown) {
			if (code === null || code === undefined) return void (fields[kHasExitCode] = 0);
			let value = code;
			if (typeof code === "string" && code !== "" && Number.isNaN((value = Number(code)))) value = code;
			validateInteger(value, "code");
			fields[kExitCode] = value as number;
			fields[kHasExitCode] = 1;
		},
	});

	// -- the standard streams, signals ----------------------------------------------------
	// Node's own file for a main thread makes both, once there is use for either.
	let started = false;
	const start = (): void => {
		if (!started) mainThread();
		started = true;
	};
	for (const name of ["stdin", "stdout", "stderr"]) {
		accessor(name, () => {
			start();
			return p[name];
		});
	}
	p.on("newListener", (type: unknown) => {
		if (type === "multipleResolves") real.on(type as any, () => {}); // so that the platform tells of them
		if (started || typeof type !== "string" || !(type in SIGNALS)) return;
		start();
		d.internal("internal/process/signal").startListeningIfSignal(type);
	});

	// -- errors nobody caught ----------------------------------------------------------------
	/** What C++ prints (ReportFatalException() of node_errors.cc). */
	const print = (e: any): void => {
		const { arrow_message_private_symbol: arrowSymbol, decorated_private_symbol: decorated } = privateSymbols;
		const isObject = (typeof e === "object" && e !== null) || typeof e === "function";
		let out = "";
		let trace: unknown, arrow: unknown;
		try {
			if (isObject) {
				arrow = e[arrowSymbol] ?? sourceOf(e);
				const { fatalExceptionStackEnhancers: enhance } = lib.require("internal/errors") as any;
				if ((lib.require("util") as typeof import("node:util")).types.isNativeError(e)) {
					enhance.beforeInspector(e);
					trace = enhance.afterInspector(e);
				} else trace = e.stack;
			}
			if (trace !== undefined && String(trace)) out = typeof arrow === "string" && !e[decorated] ? `${arrow}\n${String(trace)}\n` : `${String(trace)}\n`;
			else {
				if (isObject && e.message !== undefined && e.name !== undefined) out = `${String(e.name)}: ${String(e.message)}\n`;
				else out = `Uncaught:\n${(lib.require("util") as typeof import("node:util")).inspect(e)}\n`;
				if (!d.option("--trace-uncaught")) out += `(Use \`${p.argv0} --trace-uncaught ...\` to show where the exception was thrown)\n`;
			}
		} catch { /* a getter of the error's: what there is so far */ }
		if (d.option("--extra-info-on-fatal-exception") !== false) out += `\nNode.js ${p.version}\n`;
		d.writeErr(out);
	};
	/** The line an error comes from, as V8 tells it with one that is thrown. */
	const sourceOf = (e: unknown): string | undefined => {
		const { sourceLine, scriptResourceName, lineNumber, startColumn } = (lib.internalBinding("errors") as any).getErrorSourcePositions?.(e) ?? {};
		// Once the stack was read, it answers with the place that asks here.
		if (!scriptResourceName || !String((e as Error).stack).includes(`${scriptResourceName}:${lineNumber}`)) return undefined;
		return `${scriptResourceName}:${lineNumber}\n${sourceLine}\n${sourceLine.slice(0, startColumn).replace(/[^\t]/g, " ")}^\n`;
	};
	const end = (code: number) => d.quit(fields[kHasExitCode] ? fields[kExitCode]! : code);
	/** With --abort-on-uncaught-exception the engine aborts where the error is thrown, whoever listens for it. */
	const abortOn = (e: unknown): void => {
		if (!d.option("--abort-on-uncaught-exception") || p.hasUncaughtExceptionCaptureCallback()) return;
		print(e);
		raw.abort();
	};
	// C++ calls it for what is thrown, and for a rejected promise nobody handles.
	(real as any)._fatalException = (e: unknown, fromPromise: boolean): boolean => {
		abortOn(e);
		let handled: unknown;
		try {
			handled = p._fatalException(e, fromPromise);
		} catch (thrown) {
			abortOn(thrown);
			print(thrown);
			d.quit(7);
			return true;
		}
		if (handled === false) {
			print(e);
			end(1);
		}
		return true;
	};

	// -- promises ----------------------------------------------------------------------------
	// The platform's own internal/process/promises tells its process of them, which passes that on.
	const { emit } = real;
	real.emit = function (this: NodeJS.Process, name: string, ...a: unknown[]): boolean {
		if (name === "unhandledRejection" || name === "rejectionHandled" || name === "multipleResolves") return p.emit(name, ...a);
		return (emit as any).call(this, name, ...a);
	} as typeof real.emit;
	p._tickCallback = (real as any)._tickCallback;
}

/**
 * --unhandled-rejections: the platform's internal/process/promises has read
 * its own options. For a mode it does not have the program gets Node's queue
 * of ticks, which rejections are part of, anew: as Node's bootstrap makes it,
 * once nothing is left in the old one.
 */
export function setupRejections(d: ProcessDeps): void {
	const { lib, real, process: p } = d;
	const mode = d.option("--unhandled-rejections");
	if (!mode || mode === "throw") return;
	const promises = {}, queue = {};
	const own: Record<string, unknown> = { "internal/process/promises": promises };
	const load = (id: string) => own[id] ?? d.internal(id);
	(real as any)._tickCallback();
	run(lib, "internal/process/promises", p, load, (name) => lib.internalBinding(name), promises);
	run(lib, "internal/process/task_queues", p, load, (name) => lib.internalBinding(name), queue);
	const { nextTick, runNextTicks } = (queue as any).setupTaskQueue();
	Object.assign(real, { nextTick, _tickCallback: runNextTicks });
	p.nextTick = nextTick;
	const { processImmediate, processTimers } = (lib.require("internal/timers") as any).getTimerCallbacks(runNextTicks);
	(lib.internalBinding("timers") as any).setupTimers(processImmediate, processTimers);
	p._tickCallback = runNextTicks;
}

/** Run a file of Node's lib/ for `process`, with a require() and bindings of its own. */
export function run(lib: NodeLib, id: string, process: unknown, require: (id: string) => unknown, internalBinding: (name: string) => unknown, exports: object = {}): object {
	const module = { exports };
	lib.compile(lib.source(id), ["exports", "require", "module", "process", "internalBinding", "primordials"], `node:${id}`)(exports, require, module, process, internalBinding, lib.primordials);
	return module.exports === exports ? exports : Object.assign(exports, module.exports);
}
