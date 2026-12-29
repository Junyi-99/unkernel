// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Node's internal/util for what is compiled on the guest (nodefs.ts,
// nodechild.ts): the functions that warn on the process or read its directory
// come from a copy compiled with the program's process, all others are the
// platform's own, whose symbols its other modules (util, buffer) know.

import type { NodeLib } from "./nodelib.ts";

const OF_THE_PROGRAM = ["deprecate", "pendingDeprecate", "deprecateProperty", "deprecateInstantiation", "emitExperimentalWarning", "getDeprecationWarningEmitter", "getCWDURL"];

export function programUtil(lib: NodeLib, d: { process: any; require(id: string): any; internalBinding(name: string): unknown }): any {
	const m: { exports: any } = { exports: {} };
	const fn = lib.compile(lib.source("internal/util"), ["exports", "require", "module", "process", "internalBinding", "primordials"], "node:internal/util");
	fn(m.exports, d.require, m, d.process, d.internalBinding, lib.primordials);
	const own: any = {
		// The binding's would require the platform's modules: fs's opendir, from its own files.
		defineLazyProperties(target: object, id: string, keys: string[], enumerable = true) {
			for (const key of keys) {
				let value: unknown, known = false;
				Object.defineProperty(target, key, {
					enumerable, configurable: true,
					get: () => (known ? value : ((known = true), (value = d.require(id)[key]))),
					set: (v) => ((known = true), (value = v)),
				});
			}
		},
	};
	for (const k of OF_THE_PROGRAM) if (k in m.exports) own[k] = m.exports[k];
	const theirs = Object.getOwnPropertyDescriptors(lib.require("internal/util") as object);
	return Object.defineProperties(own, Object.fromEntries(Object.entries(theirs).filter(([k]) => !Object.hasOwn(own, k))));
}
