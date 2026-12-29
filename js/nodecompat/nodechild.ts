// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Node's own `child_process` (lib/child_process.js, internal/child_process)
// on the guest's processes: the platform gives the sources of the Node it
// runs, and here they are compiled with the bindings being childbinding.ts,
// so spawn, exec, fork, their options and errors, and the streams of a child
// are Node's. What they require that does not reach processes or files is
// the platform's own.

import { createChildBinding, type ChildBindingDeps } from "./childbinding.ts";
import { matches, type NodeLib } from "./nodelib.ts";
import { uvBinding } from "./svc.ts";

/** The modules compiled from source here. */
export const CHILD_COMPILED = /^(child_process|internal\/child_process|internal\/child_process\/serialization|internal\/socket_list)$/;

export const isOwnChild = (id: string): boolean => id.startsWith("internal/") && matches(CHILD_COMPILED, id);
export const hasChildBinding = (name: string): boolean => matches(/^(process_wrap|pipe_wrap|spawn_sync)$/, name);

export function createNodeChildProcess(lib: NodeLib, d: ChildBindingDeps & { timers: unknown; internal?(id: string): unknown }) {
	const b = createChildBinding(d);
	const cache = new Map<string, { exports: any }>();
	const internalBinding = (name: string): unknown => (name === "uv" ? { ...(lib.internalBinding(name) as object), ...uvBinding() } : b.binding(name) ?? lib.internalBinding(name));

	// Neither datagram sockets nor the net of the platform: the pipes' own.
	const replaced: Record<string, unknown> = {
		net: b.net,
		dgram: { Socket: class Socket {} },
		"internal/dgram": { kStateSymbol: Symbol("state") },
		timers: d.timers,
	};
	const require = (id: string): any => {
		if (id.startsWith("node:")) id = id.slice(5);
		if (Object.hasOwn(replaced, id)) return replaced[id];
		// With --permission a child gets the program's options.
		if (d.internal && (id === "internal/process/permission" || id === "internal/options")) return d.internal(id);
		if (!matches(CHILD_COMPILED, id)) return lib.require(id);
		let m = cache.get(id);
		if (m) return m.exports;
		m = { exports: {} };
		cache.set(id, m);
		const fn = lib.compile(lib.source(id), ["exports", "require", "module", "process", "internalBinding", "primordials"], `node:${id}`);
		fn(m.exports, require, m, d.process, internalBinding, lib.primordials);
		return m.exports;
	};
	return {
		module: require("child_process"),
		/** For the other loaders and the program (internals.ts); the bindings that are only classes to tell handles by are not among them. */
		owner: {
			owns: isOwnChild,
			get: require,
			binding: (name: string) => (hasChildBinding(name) ? internalBinding(name) : undefined),
		},
	};
}
