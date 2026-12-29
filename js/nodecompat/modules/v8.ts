// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// v8: Node's own lib/ on the guest (nodemods.ts), so that a heap snapshot is
// written to the guest's files. The engine it asks is the platform's, whose
// thread the program has for itself.

import type { ModuleDeps, ModuleSpec } from "../nodemods.ts";

/** triggerHeapSnapshot() of C++: the snapshot as a file, and its name. */
function writer(d: ModuleDeps) {
	const { createHeapSnapshotStream } = d.lib.internalBinding("heap_utils") as any;
	let seq = 0;
	return (filename: unknown, options: Uint8Array): unknown => {
		// (As Node: a name of its own making is asked for by its directory.)
		d.permission?.check("fs.write", filename === undefined ? d.cwd() : String(filename));
		if (filename === undefined) {
			// DiagnosticFilename: Heap.DATE.TIME.PID.THREAD.SEQ.heapsnapshot
			const now = new Date();
			const two = (n: number, len = 2) => String(n).padStart(len, "0");
			const date = `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}.${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
			const dir = d.option("--diagnostic-dir");
			filename = `${dir ? `${dir}/` : ""}Heap.${date}.${d.process.pid}.${d.builtin("worker_threads").threadId}.${two(++seq, 3)}.heapsnapshot`;
		}
		const fs = d.builtin("fs") as typeof import("node:fs");
		const fd = fs.openSync(filename as string, "w", 0o600);
		try {
			// V8 gives all of it before readStart() returns.
			const { streamBaseState, kReadBytesOrError } = d.lib.internalBinding("stream_wrap") as any;
			const handle = createHeapSnapshotStream(options);
			handle.onread = (chunk?: ArrayBuffer) => {
				const n = streamBaseState[kReadBytesOrError];
				if (chunk && n > 0) fs.writeSync(fd, new Uint8Array(chunk, 0, n));
			};
			handle.readStart();
		} finally {
			fs.closeSync(fd);
		}
		return filename;
	};
}

export const v8: ModuleSpec = {
	names: ["v8"],
	compiled: /^v8$/,
	binding(name, d) {
		if (name === "heap_utils") return { ...(d.lib.internalBinding(name) as object), triggerHeapSnapshot: writer(d) };
		if (name === "v8") {
			const refuse = () => {
				d.permission?.check("fs.write", d.cwd());
				throw Object.assign(new Error("v8.setHeapSnapshotNearHeapLimit() is not supported by nodecompat: the engine would write the host's files"), { code: "ERR_UNSUPPORTED_OPERATION" });
			};
			return {
				...(d.lib.internalBinding(name) as object), setHeapSnapshotNearHeapLimit: refuse,
				// Flags are the whole process's, the kernel's too, and some let a program break V8's memory: they have no
				// effect. But for gc(), which a program gets with one and a new context right after it.
				setFlagsFromString(flags: string) {
					const on = /^--expose[-_]gc$/.test(flags.trim());
					if (!on || !d.exposeGc) return;
					d.exposeGc(true);
					setImmediate(() => d.exposeGc!(false)).unref();
				},
			};
		}
		// Where coverage is written is the host's: none.
		if (name === "profiler") return { setCoverageDirectory() {}, setSourceMapCacheGetter() {}, takeCoverage() {}, stopCoverage() {} };
		return undefined;
	},
};
