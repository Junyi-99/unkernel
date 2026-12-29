// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// `node --permission`: what C++ does for it in Node (src/permission), under
// lib/internal/process/permission.js. Each way to the guest that Node checks
// is checked here: the fs binding (guardFs), a child process, a worker thread.
//
// This is the program's own restriction, asked for on its command line, on
// what it does inside the guest: as in Node, a "seat belt" for trusted code.
// It is no protection of the host, and nothing of the host's depends on it:
// what the program reaches is the guest's with it and without.

import type { NodeLib } from "./nodelib.ts";
import type { ProgramOptions } from "./options.ts";

export type Scope = "fs" | "fs.read" | "fs.write" | "child" | "worker" | "wasi" | "inspector" | "addon" | "openssl.store";

/** For each scope: the name in errors, the option that allows it, the diagnostics channel. */
const SCOPES: Record<Scope, [name: string, flag: string, channel: string]> = {
	fs: ["FileSystem", "--allow-fs-read", "fs"],
	"fs.read": ["FileSystemRead", "--allow-fs-read", "fs"],
	"fs.write": ["FileSystemWrite", "--allow-fs-write", "fs"],
	child: ["ChildProcess", "--allow-child-process", "child"],
	worker: ["WorkerThreads", "--allow-worker", "worker"],
	wasi: ["WASI", "--allow-wasi", "wasi"],
	inspector: ["Inspector", "--allow-inspector", "inspector"],
	addon: ["Addon", "--allow-addons", "addon"],
	"openssl.store": ["OpenSSLStore", "--allow-openssl-store", "openssl-store"],
};

export interface PermissionDeps {
	options: ProgramOptions;
	path: typeof import("node:path").posix;
	cwd(): string;
	isDirectory(path: string): boolean;
	/** The thread's own script, which it may read. */
	script?: string;
	diagnostics: typeof import("node:diagnostics_channel");
}

export interface Permission {
	has(scope: string, reference?: unknown): boolean;
	drop(scope: string, reference?: unknown): void;
	/** Throws Node's ERR_ACCESS_DENIED where the program may not. */
	check(scope: Scope, resource?: string): void;
}

/** What may be read, or written. */
interface Files { all: boolean; paths: Set<string> }

/** Only for a program started with --permission. */
export function createPermission(d: PermissionDeps): Permission {
	const { given } = d.options;
	/** --permission-audit: what would be refused is only told of. */
	const audit = !given("--permission");
	const { resolve } = d.path;
	const place = (p: string) => resolve(d.cwd(), p);
	/** A directory stands for all in it; what follows a "*" does not count. */
	const entry = (p: string) => {
		const at = place(p), star = at.indexOf("*");
		if (star >= 0) return at.slice(0, star + 1);
		return d.isDirectory(at) ? (at === "/" ? "/*" : `${at}/*`) : at;
	};
	const files = (list: string[]): Files => ({ all: list.includes("*"), paths: new Set(list.filter((p) => p !== "*").map(entry)) });
	const own = [...d.script !== undefined ? [d.script] : [], ...((given("--require") ?? []) as string[]).filter((p) => /^\.{0,2}\//.test(p))];
	const fs: Record<"fs.read" | "fs.write", Files> = {
		"fs.read": files([...given("--allow-fs-read") ?? [], ...own]),
		"fs.write": files(given("--allow-fs-write") ?? []),
	};
	const allowed = new Set(Object.keys(SCOPES).filter((s) => !s.startsWith("fs") && given(SCOPES[s as Scope][1])));

	function may(scope: Scope, resource: string): boolean {
		if (scope === "fs") return fs["fs.read"].all && fs["fs.write"].all;
		if (scope !== "fs.read" && scope !== "fs.write") return allowed.has(scope);
		const { all, paths } = fs[scope];
		if (all || !resource) return all;
		const at = place(resource);
		for (const p of paths) {
			if (!p.endsWith("*")) {
				if (p === at) return true;
			} else if (at.startsWith(p.slice(0, -1)) || (p.endsWith("/*") && at === p.slice(0, -2))) return true;
		}
		return false;
	}
	function publish(scope: Scope, resource: string, drop?: true): void {
		const [permission, , channel] = SCOPES[scope];
		const c = d.diagnostics.channel(`node:permission-model:${channel}`);
		if (c.hasSubscribers) c.publish({ permission, resource, drop });
	}
	const known = (scope: string): scope is Scope => Object.hasOwn(SCOPES, scope);
	const text = (reference: unknown): string => (reference === undefined || reference === null ? "" : String(reference));

	const has = (scope: Scope, resource: string): boolean => {
		if (may(scope, resource)) return true;
		publish(scope, resource);
		return false;
	};
	return {
		has: (scope, reference) => known(scope) && has(scope, text(reference)),
		drop(scope, reference) {
			if (!known(scope)) return;
			const resource = text(reference);
			for (const kind of ["fs.read", "fs.write"] as const) {
				if (scope !== "fs" && scope !== kind) continue;
				// Of what was given as "*" nothing can be taken away by itself.
				if (!resource) fs[kind] = { all: false, paths: new Set() };
				else if (!fs[kind].all) fs[kind].paths.delete(entry(resource));
			}
			allowed.delete(scope);
			publish(scope, resource, true);
		},
		check(scope, resource = "") {
			if (has(scope, resource) || audit) return;
			const [permission, flag] = SCOPES[scope];
			const e = new Error(`Access to this API has been restricted. Use ${flag} to manage permissions.`);
			throw Object.assign(e, { code: "ERR_ACCESS_DENIED", permission, resource });
		},
	};
}

type Check = (a: any[]) => [Scope, unknown][];
const read: Check = ([path]) => [["fs.read", path]];
const write: Check = ([path]) => [["fs.write", path]];
/** By what the flags of an open() ask for; O_APPEND, O_CREAT and O_TRUNC write whatever the rest says. */
const open = (flags: number, path: unknown): [Scope, unknown][] => {
	// One that reads a file by its descriptor was allowed when it was opened.
	if (typeof path === "number") return [];
	const how = flags & 3;
	return [...how !== 1 ? [["fs.read", path] as [Scope, unknown]] : [], ...how !== 0 || flags & (0o2000 | 0o100 | 0o1000) ? [["fs.write", path] as [Scope, unknown]] : []];
};
const fromTo: Check = ([from, to]) => [["fs.read", from], ["fs.write", to]];

/** The functions of the binding that C++ checks, and for what. lib/ itself checks lstat, symlink and those on descriptors. */
const CHECKED: Record<string, Check> = {
	access: read, existsSync: read, stat: read, statfs: read, readdir: read, readlink: read, realpath: read, opendir: read, opendirSync: read,
	open: ([path, flags]) => open(flags, path), openFileHandle: ([path, flags]) => open(flags, path),
	readFileUtf8: ([path, flags]) => open(flags, path), writeFileUtf8: ([path, , flags]) => open(flags, path),
	chmod: write, chown: write, lchown: write, utimes: write, lutimes: write, mkdir: write, rmdir: write, rmSync: write, unlink: write,
	mkdtemp: ([prefix]) => [["fs.write", `${prefix}XXXXXX`]],
	rename: ([from, to]) => [["fs.read", from], ["fs.write", from], ["fs.write", to]],
	link: ([from, to]) => [["fs.read", from], ["fs.write", from], ["fs.write", to]],
	copyFile: fromTo, cpSyncCheckPaths: fromTo, cpSyncOverrideFile: fromTo, cpSyncCopyDir: fromTo,
};
/** Those that throw at once also when they are asked for a callback. */
const THROWS = new Set(["chmod", "utimes", "lutimes", "mkdir"]);

/** Checks the paths fs is asked for: `binding` is internalBinding("fs"), or "fs_dir". */
export function guardFs(binding: any, permission: Permission, Buf: typeof Buffer, nextTick: (fn: () => void) => void): void {
	const text = (p: unknown): string => (typeof p === "string" ? p : Buf.from(p as Uint8Array).toString());
	for (const [name, wants] of Object.entries(CHECKED)) {
		const f = binding[name];
		if (!f) continue;
		binding[name] = function (...a: any[]) {
			try {
				for (const [scope, path] of wants(a)) permission.check(scope, text(path));
			} catch (e) {
				if (binding.kUsePromises && a.includes(binding.kUsePromises)) return Promise.reject(e);
				const req = THROWS.has(name) ? undefined : a.find((x) => typeof x?.oncomplete === "function");
				if (!req) throw e;
				return void nextTick(() => req.oncomplete(e));
			}
			return f.apply(this, a);
		};
	}
	for (const name of ["StatWatcher", "FSEvent"]) {
		const proto = binding[name]?.prototype;
		if (!proto) continue;
		const { start } = proto;
		proto.start = function (path: unknown, ...rest: unknown[]) {
			permission.check("fs.read", text(path));
			return start.call(this, path, ...rest);
		};
	}
}

/**
 * A private key may be named by a URL, which OpenSSL opens itself: the platform's, on the host. So it is refused, in
 * any program; first of all as Node does where the program may not.
 */
export function guardKeyStore(lib: NodeLib, permission?: Permission): void {
	const url = lib.require("internal/url") as any;
	const { isURLInstance } = url;
	// Of lib/, internal/crypto/keys alone asks this, before it hands the URL on.
	url.isURLInstance = (value: unknown): boolean => {
		if (!isURLInstance(value)) return false;
		permission?.check("openssl.store");
		throw Object.assign(new Error("a private key by its URL is not supported by nodecompat (OpenSSL would read it on the host, not in the guest): read the file and pass what it has"), { code: "ERR_UNSUPPORTED_OPERATION" });
	};
}

/** What Node's start does about it (initializePermission of lib/internal/process/pre_execution.js). */
export function setupPermission(proc: any, options: ProgramOptions, path: object, lib: NodeLib, own: { has: unknown; drop: unknown }): void {
	const { given } = options;
	const { ERR_ACCESS_DENIED } = (lib.require("internal/errors") as any).codes;
	proc.binding = function binding() {
		throw new ERR_ACCESS_DENIED("process.binding");
	};
	// Guarantee path module isn't monkey-patched to bypass permission model
	Object.freeze(path);
	for (const [i, flag] of [[1, "--allow-addons"], [2, "--allow-child-process"], [4, "--allow-inspector"], [5, "--allow-wasi"], [6, "--allow-worker"], [7, "--allow-openssl-store"]] as const) {
		if (given(flag)) proc.emitWarning(`The flag ${flag} must be used with extreme caution. It could invalidate the permission model.`, "SecurityWarning", `PERM000${i}`);
	}
	for (const flag of ["--allow-fs-read", "--allow-fs-write"]) {
		const value: string[] = given(flag) ?? [];
		if (value.length === 1 && value[0]!.includes(",")) {
			proc.emitWarning(`The ${flag} CLI flag has changed. Passing a comma-separated list of paths is no longer valid. Documentation can be found at https://nodejs.org/api/permissions.html#file-system-permissions`, "Warning");
		}
	}
	Object.defineProperty(proc, "permission", { enumerable: true, configurable: false, value: { has: own.has, drop: own.drop } });
}
