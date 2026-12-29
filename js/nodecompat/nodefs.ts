// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Node's own `fs` (lib/fs.js, fs/promises and internal/fs) on the guest's
// file systems: the platform gives the sources of the Node it runs, and here
// they are compiled with internalBinding('fs') being fsbinding.ts, so what a
// program sees of fs (arguments checked, errors, streams, FileHandle, cp, rm,
// glob) is Node's. What they require that does not touch files is the
// platform's own.

import { createFsBinding, FS_CONSTANTS, uvError, type FsBindingDeps } from "./fsbinding.ts";
import { programUtil } from "./libutil.ts";
import { matches, type NodeLib } from "./nodelib.ts";

/**
 * The modules compiled from source here: fs, and what would otherwise reach
 * the platform's files or see its working directory.
 */
export const FS_COMPILED = /^(fs|fs\/promises|path|internal\/fs\/.+|internal\/streams\/fast-utf8-stream)$/;

const ERRNOS = { EPERM: 1, ENOENT: 2, EBADF: 9, EEXIST: 17, ENOTDIR: 20, EISDIR: 21, EINVAL: 22, ENOSPC: 28, ENOSYS: 38 };

export function createNodeFs(lib: NodeLib, d: Omit<FsBindingDeps, "checkFd" | "checkMode" | "dropped"> & {
	process: any;
	option(name: string): any;
	/** Puts more around the functions of the bindings: what a thread has open (workers.ts), permissions (permission.ts). */
	adapt?(b: ReturnType<typeof createFsBinding>): void;
	/** lib's internal/process/permission for the program, if it is started with --permission. */
	permission?: () => unknown;
}) {
	const validate = (value: unknown, name: string, max?: number) => (lib.require("internal/validators") as any).validateInt32(value, name, 0, max);
	let told = false;
	const binding = createFsBinding({
		...d,
		dropped(fd) {
			d.process.emitWarning(`Closing file descriptor ${fd} on garbage collection`);
			if (told) return;
			told = true;
			d.process.emitWarning("Closing a FileHandle object on garbage collection is deprecated. Please close FileHandle objects explicitly using FileHandle.prototype.close(). "
				+ "In the future, an error will be thrown if a file descriptor is closed during garbage collection.", "DeprecationWarning", "DEP0137");
		},
		checkFd: (fd) => validate(fd, "fd"),
		checkMode: (mode) => {
			if (mode === undefined || mode === null) return 0;
			validate(mode, "mode", 7);
			return mode as number;
		},
	});
	d.adapt?.(binding);
	// What C++ throws has the function of lib/ that called it on top of its stack, not the binding's own.
	for (const [name, f] of Object.entries(binding.fs as Record<string, any>)) {
		if (typeof f !== "function" || /^[A-Z]/.test(name)) continue;
		(binding.fs as any)[name] = function native(this: unknown, ...args: unknown[]) {
			try {
				return f.apply(this, args);
			} catch (e) {
				Error.captureStackTrace(e as Error, native);
				throw e;
			}
		};
	}
	const constants = Object.assign(Object.create(null), FS_CONSTANTS);
	const cache = new Map<string, { exports: any }>();
	const own = new Map<string, unknown>();

	const internalBinding = (name: string): unknown => {
		if (name === "fs") return binding.fs;
		if (name === "fs_dir") return binding.fsDir;
		if (name === "fs_event_wrap") return binding.fsEvent;
		if (name === "constants") {
			const c = lib.internalBinding("constants") as any;
			return { fs: constants, os: { ...c.os, errno: { ...c.os?.errno, ...ERRNOS } }, zlib: c.zlib };
		}
		if (name === "uv") return { UV_ENOSPC: -ERRNOS.ENOSPC, UV_ENOENT: -ERRNOS.ENOENT };
		return lib.internalBinding(name);
	};

	/** What the platform's modules would do with its own machine, done with the guest's. */
	const replaced: Record<string, () => unknown> = {
		// Only what is on when given: the table of all options would be made for this at each start.
		"internal/options": () => ({ ...lib.require("internal/options") as object, getOptionValue: d.option }),
		// Deprecation warnings go to the program's process, not the platform's.
		"internal/util": () => programUtil(lib, { process: d.process, require, internalBinding }),
		// The errors of libuv: where the platform has no libuv, with the guest's names.
		"internal/errors": () => {
			const errors = lib.require("internal/errors") as any;
			const UVException = function (o: { errno: number; syscall: string; path?: string; dest?: string }) {
				return uvError(-o.errno, o.syscall, o.path, o.dest);
			};
			return Object.defineProperties({ UVException }, Object.fromEntries(Object.entries(Object.getOwnPropertyDescriptors(errors)).filter(([k]) => k !== "UVException")));
		},
		// fs.openAsBlob: the platform's would read its own file.
		"internal/blob": () => ({
			createBlobFromFilePath(path: string, options: { type?: string } = {}) {
				try {
					const bytes = (require("fs") as any).readFileSync(path);
					return new Blob([bytes], { type: options.type ?? "" });
				} catch (e) {
					if ((e as any).code === "ERR_ACCESS_DENIED") throw e;
					return undefined;
				}
			},
		}),
		...d.permission && { "internal/process/permission": d.permission },
	};

	const require = (id: string): any => {
		if (id.startsWith("node:")) id = id.slice(5);
		if (Object.hasOwn(replaced, id)) {
			if (!own.has(id)) own.set(id, replaced[id]!());
			return own.get(id);
		}
		if (!matches(FS_COMPILED, id)) return lib.require(id);
		let m = cache.get(id);
		if (m) return m.exports;
		m = { exports: {} };
		cache.set(id, m);
		const fn = lib.compile(lib.source(id), ["exports", "require", "module", "process", "internalBinding", "primordials"], `node:${id}`);
		fn(m.exports, require, m, d.process, internalBinding, lib.primordials);
		return m.exports;
	};

	const fs = require("fs");
	return {
		fs, promises: require("fs/promises"), binding: binding.fs as any, dir: binding.fsDir as any, internal: require,
		/** For the other loaders and the program (internals.ts). */
		owner: {
			owns: (id: string) => id.startsWith("internal/") && matches(FS_COMPILED, id),
			get: require,
			binding: (name: string) => (matches(/^fs($|_)/, name) ? internalBinding(name) : undefined),
		},
		createBlobFromFilePath: (path: string, options?: object) => require("internal/blob").createBlobFromFilePath(path, options),
	};
}
