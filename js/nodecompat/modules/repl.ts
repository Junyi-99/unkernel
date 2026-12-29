// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// repl and readline: Node's own lib/ on the guest (nodemods.ts). A readline
// interface keeps its history with repl's module for that, which reads and
// writes files, and asks the process for its terminal. The modules a REPL
// loads are those of the runtime's own CommonJS loader; its import() is the
// platform's, whose hooks (esm.ts) answer from the guest.

import { SCHEME_ONLY, type ModuleSpec } from "../nodemods.ts";

export const repl: ModuleSpec = {
	names: ["readline", "readline/promises", "repl"],
	compiled: /^(repl|readline|readline\/promises|internal\/(repl|main\/repl|repl\/.+|readline\/.+|modules\/helpers))$/,
	replaced: (d) => ({
		"internal/modules/cjs/loader": () => {
			const Module = d.builtin("module");
			return {
				Module,
				/** require.resolve() of what internal/modules/helpers makes. */
				resolveForCJSWithHooks(request: string, parent: any) {
					const filename = Module._resolveFilename(request, parent);
					return { filename, url: Module.isBuiltin(filename) ? request : undefined };
				},
			};
		},
		// `node -i` (internal/main/repl): the runtime has done what comes before the program.
		"internal/process/pre_execution": () => ({ prepareMainThreadExecution() {}, markBootstrapComplete() {} }),
		"internal/modules/run_main": () => ({ runEntryPointWithESMLoader: (run: () => unknown) => run() }),
		// evalScript(name, code, breakFirstLine, print): for -i -e.
		"internal/process/execution": () => ({ evalScript: (_name: string, code: string, _break: boolean, print: boolean) => d.evalString(code, print) }),
		// The list of built-in modules: the program's, not the platform's (whose module for it cannot be required).
		"internal/bootstrap/realm": () => {
			const { isBuiltin } = d.builtin("module");
			return {
				BuiltinModule: {
					canBeRequiredByUsers: isBuiltin,
					normalizeRequirableId: (id: string) => (isBuiltin(id) ? id.replace(/^node:/, "") : undefined),
					getSchemeOnlyModuleNames: () => [...SCHEME_ONLY].filter((n) => isBuiltin(`node:${n}`)),
				},
			};
		},
	}),
};
