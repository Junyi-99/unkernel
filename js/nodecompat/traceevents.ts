// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// internalBinding("trace_events") for the program: lib/trace_events.js,
// --trace-event-categories and what of lib/ traces (console, http, async
// hooks) work over it, and the log is a file of the guest's.
//
// The platform's own tracing agent cannot do it: it is one for all programs
// there are, and writes its files on the host. So the categories only C++
// or the engine have are not in the log: v8, node.environment,
// node.bootstrap, node.threadpoolwork, node.vm.script,
// node.promises.rejections, and of node.async_hooks the resources that C++
// makes. Those of files and sockets are made here, around the bindings.

import type { Permission } from "./permission.ts";

/** What a worker thread takes over from its parent: threads write to one file, each what it has gathered. */
export interface TraceLog {
	fd: number;
	categories: string[];
}

export interface TraceDeps {
	/** --trace-event-categories and --trace-event-file-pattern. */
	given(name: string): any;
	process: any;
	threadId: number;
	threadName: string;
	/** Of the thread that started this one. */
	inherited?: TraceLog;
	/** The functions of internalBinding("fs") as they were made, which nothing traces or checks. */
	files: { open(path: string, flags: number, mode: number): number; writeBuffer(fd: number, data: Uint8Array, offset: number, length: number, position: null): number; close(fd: number): void };
	/** internalBinding("fs") and ("fs_dir") as fs has them. */
	fs?: { binding: any; dir: any };
	permission?: Permission;
	/** An internal module of lib/, on the guest, and the binding of one (nodemods.ts). */
	internal(id: string): any;
	internalBinding(name: string): any;
}

/** Events held back until the next write, and for how long at most (in microseconds) while others come. */
const MANY = 1000, LONG = 1e6;
const O_WRONLY_CREAT_TRUNC_APPEND = 0o1 | 0o100 | 0o1000 | 0o2000;

export type Tracing = ReturnType<typeof createTracing>;

export function createTracing(d: TraceDeps) {
	const { process: proc, inherited } = d;
	/** What is asked for: by the command line (or the parent thread), and by each Tracing object that is enabled. */
	const asked = new Set<readonly string[]>();
	/** For each category, or list of them, that was asked about: whether it is traced. lib/ reads it from the array. */
	const enabled = new Map<string, Uint8Array>();
	const log = { fd: inherited?.fd ?? -1, text: "", events: 0, written: 0, ended: false };
	let title = proc.title;
	let asyncHooks: { enable(): void; disable(): void } | undefined;
	let onUpdate: ((asyncHooks: boolean) => void) | undefined;

	const now = () => Number(proc.hrtime.bigint() / 1000n);
	const isOn = (group: string): boolean => {
		const names = group.split(",");
		for (const list of asked) if (list.some((c) => names.includes(c))) return true;
		return false;
	};
	const buffer = (group: string): Uint8Array => {
		let b = enabled.get(group);
		if (!b) enabled.set(group, (b = new Uint8Array([Number(isOn(group))])));
		return b;
	};

	function flush(): void {
		if (log.fd < 0 || !log.text) return;
		const data = new TextEncoder().encode(log.text);
		log.text = "";
		log.events = 0;
		log.written = now();
		for (let o = 0; o < data.length;) o += d.files.writeBuffer(log.fd, data, o, data.length - o, null);
	}
	function add(ph: string, cat: string, name: string, args: object = {}, id?: string): void {
		if (log.fd < 0 || log.ended) return;
		const ts = now();
		// Before each but the first of the file, which the main thread writes.
		log.text += `${log.text || log.written || inherited ? "," : '{"traceEvents":['}${JSON.stringify({ pid: proc.pid, tid: proc.pid + d.threadId, ts, ph, cat, name, dur: 0, id, args })}`;
		if (++log.events >= MANY || ts - log.written > LONG) flush();
	}
	const meta = (name: string, args: object) => add("M", "__metadata", name, args);

	function open(): void {
		if (log.fd >= 0 || log.ended) return;
		const file = (d.given("--trace-event-file-pattern") ?? "node_trace.${rotation}.log").replaceAll("${pid}", proc.pid).replaceAll("${rotation}", "1");
		// A program may ask for what its command line does not only where it may write it.
		if (!d.given("--trace-event-categories")) d.permission?.check("fs.write", file);
		try {
			log.fd = d.files.open(file, O_WRONLY_CREAT_TRUNC_APPEND, 0o644);
		} catch (e) {
			log.ended = true;
			proc.stderr.write(`Could not open trace file ${file}: ${(e as Error).message.replace(/^\w+: |, open .*$/gs, "")}\n`);
			return;
		}
		const { versions, arch, platform, release } = proc;
		meta("process_name", { name: title });
		meta("version", { node: versions.node });
		meta("thread_name", { name: "JavaScriptMainThread" });
		meta("node", { process: { versions, arch, platform, release } });
		flush();
	}

	function update(): void {
		for (const [group, b] of enabled) b[0] = Number(isOn(group));
		if (d.fs && !traced && Object.values(FS_GROUPS).some(isOn)) traceFs(d.fs);
		if (!connects && isOn(NET)) traceConnects();
		const hooks = isOn("node.async_hooks");
		if (hooks) (asyncHooks ??= d.internal("internal/trace_events_async_hooks").createHook() as NonNullable<typeof asyncHooks>).enable();
		else asyncHooks?.disable();
		onUpdate?.(hooks);
	}

	// Around the functions of the bindings, once a category of theirs is asked for.
	let traced = false, connects = false, calls = 0;
	/** A request that is answered later, on `req`; or call what it returns with its end. */
	const begin = (cat: string, name: string, args: object, req: any, result: (...r: any[]) => object) => {
		const id = `0x${(++calls).toString(16)}`;
		add("b", cat, name, args, id);
		const end = (...r: unknown[]) => add("e", cat, name, result(...r), id);
		if (req) {
			const { oncomplete } = req;
			req.oncomplete = function (this: unknown, ...r: unknown[]) {
				end(...r);
				return oncomplete.apply(this, r);
			};
		}
		return end;
	};
	function traceConnects(): void {
		connects = true;
		const on = buffer(NET);
		const around = (proto: any, args: (...a: any[]) => object) => {
			const { connect } = proto;
			proto.connect = function (req: any, ...a: any[]) {
				if (on[0]) begin(NET, "connect", args(...a), req, (status) => ({ status }));
				return connect.call(this, req, ...a);
			};
		};
		around(d.internalBinding("tcp_wrap").TCP.prototype, (ip, port) => ({ ip, port }));
		around(d.internalBinding("pipe_wrap").Pipe.prototype, (path: string) => (path[0] === "\0" ? { path_type: "abstract socket", pipe_path: path.slice(1) } : { path_type: "file", pipe_path: path }));
	}
	function traceFs({ binding, dir }: NonNullable<TraceDeps["fs"]>): void {
		traced = true;
		const span = (target: any, fn: string, [sync, async = sync[0]!, names = []]: Span, group: "fs" | "fs_dir") => {
			const f = target[fn];
			if (!f) return;
			const syncOn = buffer(FS_GROUPS[`${group}.sync`]), asyncOn = buffer(FS_GROUPS[`${group}.async`]);
			target[fn] = function (...a: any[]) {
				const req = a.find((x) => typeof x?.oncomplete === "function");
				const promised = !req && binding.kUsePromises && a.includes(binding.kUsePromises);
				if (!req && !promised) {
					if (!syncOn[0]) return f.apply(this, a);
					const cat = FS_GROUPS[`${group}.sync`];
					// One request of the guest can be several calls of libuv's.
					for (const name of sync) add("B", cat, `${group}.sync.${name}`);
					try {
						return f.apply(this, a);
					} finally {
						for (const name of [...sync].reverse()) add("E", cat, `${group}.sync.${name}`);
					}
				}
				if (!asyncOn[0]) return f.apply(this, a);
				const ended = begin(FS_GROUPS[`${group}.async`], async, Object.fromEntries(names.map((k, i) => [k, String(a[i])])), req, (err: any, r?: unknown) =>
					({ result: err ? err.errno ?? -1 : typeof r === "number" ? r : Array.isArray(r) ? (Array.isArray(r[0]) ? r[0] : r).length : 0 }));
				const r = f.apply(this, a);
				if (promised) r.then((v: unknown) => ended(undefined, v), ended);
				return r;
			};
		};
		for (const [fn, how] of Object.entries(FS_SPANS)) span(binding, fn, how, "fs");
		for (const fn of ["opendir", "opendirSync"]) span(dir, fn, [["opendir"], "opendir", ["path"]], "fs_dir");
		if (dir.DirHandle) {
			span(dir.DirHandle.prototype, "read", [["readdir"]], "fs_dir");
			span(dir.DirHandle.prototype, "close", [["closedir"]], "fs_dir");
		}
	}

	class CategorySet {
		readonly #categories: readonly string[];
		constructor(categories: readonly string[]) {
			this.#categories = [...categories];
		}
		enable(): void {
			if (!this.#categories.length || asked.has(this.#categories)) return;
			open();
			asked.add(this.#categories);
			update();
		}
		disable(): void {
			if (asked.delete(this.#categories)) update();
		}
	}

	return {
		binding: {
			CategorySet,
			hasAgent: () => true,
			getEnabledCategories: () => (asked.size ? [...asked].flat().join(",") : undefined),
			isTraceCategoryEnabled: isOn,
			getCategoryEnabledBuffer: buffer,
			setTraceCategoryStateUpdateHandler: (fn: typeof onUpdate) => void (onUpdate = fn),
			trace(phase: number, group: string, name: string, id?: number | null, data?: unknown): void {
				if (!isOn(group)) return;
				// lib/ escapes a label for the file.
				if (name.includes("\\")) name = name.replace(/\\(["\\])/g, "$1");
				add(String.fromCharCode(phase), group, name, data === undefined ? {} : { data }, id === undefined || id === null ? undefined : `0x${id.toString(16)}`);
			},
		},
		/** What the command line asks for, or a parent thread that traces. */
		start(): void {
			if (inherited) meta("thread_name", { name: `[worker ${d.threadId}] ${d.threadName || "WorkerThread"}` });
			const list = inherited?.categories ?? String(d.given("--trace-event-categories")).split(",");
			new CategorySet(list).enable();
		},
		/** For a thread this one starts. */
		log: (): TraceLog | undefined => (asked.size && log.fd >= 0 ? { fd: log.fd, categories: [...asked].flat() } : undefined),
		/** The thread ends, and with the main thread the file. */
		end(): void {
			if (log.fd < 0 || log.ended) return;
			if (!inherited) {
				if (proc.title !== title) meta("process_name", { name: (title = proc.title) });
				log.text += "]}";
			}
			log.ended = true;
			flush();
			if (!inherited) d.files.close(log.fd);
		},
	};
}

const NET = "node,node.net,node.net.native";
const FS_GROUPS = {
	"fs.sync": "node,node.fs,node.fs.sync", "fs.async": "node,node.fs,node.fs.async",
	"fs_dir.sync": "node,node.fs_dir,node.fs_dir.sync", "fs_dir.async": "node,node.fs_dir,node.fs_dir.async",
};
/** What a function of the binding is called in the log: when it blocks, when not (the first of the others, if it is left out), and its arguments then. */
type Span = [sync: string[], async?: string, names?: string[]];
const at = (name: string, async = name): Span => [[name], async, ["path"]];
const FS_SPANS: Record<string, Span> = {
	access: at("access"), existsSync: at("access"), open: at("open"), openFileHandle: at("open"), stat: at("stat"), lstat: at("lstat"), statfs: at("statfs"),
	chmod: at("chmod"), chown: at("chown"), lchown: at("lchown"), utimes: at("utimes", "utime"), lutimes: at("lutimes", "lutime"),
	mkdir: at("mkdir"), mkdtemp: at("mkdtemp"), rmdir: at("rmdir"), unlink: at("unlink"), readdir: at("readdir", "scandir"), readlink: at("readlink"), realpath: at("realpath"),
	rename: [["rename"], "rename", ["old_path", "new_path"]], link: [["link"], "link", ["src", "dest"]], copyFile: [["copyfile"], "copyfile", ["src", "dest"]],
	symlink: [["symlink"], "symlink", ["target", "path"]],
	close: [["close"]], read: [["read"]], readBuffers: [["read"]], writeBuffer: [["write"]], writeBuffers: [["write"]], writeString: [["write"]],
	fstat: [["fstat"]], fchmod: [["fchmod"]], fchown: [["fchown"]], fsync: [["fsync"]], fdatasync: [["fdatasync"]], ftruncate: [["ftruncate"]], futimes: [["futimes"], "futime"],
	readFileUtf8: [["open", "read", "close"]], writeFileUtf8: [["open", "write", "close"]],
};
