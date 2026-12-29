// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// What the program's `process` and `console` take from Node's own lib/
// (nodemods.ts): the global console, which writes to the program's streams,
// process.emitWarning() and how a warning is printed; and for what of internal/main
// runs instead of a script, the start of a program, which runtime.ts has done already.

import type { ModuleSpec } from "../nodemods.ts";

export const process: ModuleSpec = {
	names: [],
	compiled: /^internal\/(process\/(warning|per_thread|finalization)|console\/global)$/,
	binding: (name, d) => (name === "process_methods" ? {
		...d.lib.internalBinding(name) as object,
		_rawDebug: (text: string) => void d.builtin("fs").writeSync(2, `${text}\n`),
		/** What C++ does for process.loadEnvFile(). */
		loadEnvFile(path = ".env") {
			const vars = d.builtin("util").parseEnv(d.builtin("fs").readFileSync(path, "utf8"));
			for (const [k, v] of Object.entries(vars)) d.process.env[k] ??= v;
		},
	} : undefined),
	replaced: (d) => ({
		"internal/process/pre_execution": () => ({
			prepareTestRunnerMainExecution: (preload = true) => { if (preload) d.preload(); },
			prepareMainThreadExecution() {},
			markBootstrapComplete() {},
			loadPreloadModules: d.preload,
		}),
	}),
};

/** The properties of `process` that are Node's own, loaded when they are asked for. */
export function processProperties(load: (id: string) => any, internalBinding: (name: string) => any): PropertyDescriptorMap {
	const lazy = (get: () => unknown, enumerable = true): PropertyDescriptor => {
		let value: unknown, has = false;
		return { configurable: true, enumerable, get: () => (has ? value : (has = true, value = get())), set: (v) => { value = v; has = true; } };
	};
	const perThread = () => load("internal/process/per_thread");
	let made: any;
	const methods = () => (made ??= perThread().wrapProcessMethods(internalBinding("process_methods")));
	return {
		ref: lazy(() => perThread().ref),
		unref: lazy(() => perThread().unref),
		loadEnvFile: lazy(() => methods().loadEnvFile),
		_rawDebug: lazy(() => methods()._rawDebug),
		finalization: lazy(() => load("internal/process/finalization").createFinalization()),
	};
}
