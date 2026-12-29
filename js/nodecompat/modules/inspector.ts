// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// inspector, inspector/promises and the debugger of `node inspect`: Node's own
// lib/ on the guest (nodemods.ts), over the bindings of inspectorbinding.ts.
// Where the host does not allow it (node.ts) or the platform has none, the
// modules are refused, and lib/ is told that there is none.

import { createInspectorBinding, type InspectorBinding } from "../inspectorbinding.ts";
import type { ModuleDeps, ModuleSpec } from "../nodemods.ts";

const made = new WeakMap<ModuleDeps, InspectorBinding>();
function of(d: ModuleDeps, require: (id: string) => any): InspectorBinding {
	let b = made.get(d);
	if (!b) made.set(d, (b = createInspectorBinding(d, require)));
	return b;
}

export const inspector: ModuleSpec = {
	names: ["inspector", "inspector/promises"],
	compiled: /^(inspector|inspector\/promises|internal\/(inspector\/.+|inspector_async_hook|inspector_network_tracking|util\/inspector|debugger\/.+|main\/inspect))$/,
	replaced: (d, require): Record<string, () => unknown> => (d.inspect
		? {
			/** Of this runtime, not of Node's: what runtime.ts starts and ends. */
			"internal/nodecompat/inspector": () => of(d, require),
		}
		: { inspector: () => undefined, "inspector/promises": () => undefined, "internal/nodecompat/inspector": () => undefined }),
	started: { "internal/util/inspector": (exports, d) => void (d.inspect || (exports.sendInspectorCommand = (_run: unknown, failed: () => unknown) => failed())) },
	binding(name, d, require) {
		if (!d.inspect) return undefined;
		if (name === "inspector") return of(d, require).binding;
		if (name === "profiler") return of(d, require).profiler;
		if (name === "process_methods") return { ...d.lib.internalBinding(name) as object, _debugEnd: d.process._debugEnd, _debugProcess: d.process._debugProcess };
		return undefined;
	},
};
