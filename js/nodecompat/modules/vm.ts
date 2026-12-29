// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// vm with --experimental-vm-modules: Node's own lib/ (nodemods.ts) with the
// program's options, which decide whether a script's import() may call back,
// and vm.SourceTextModule and the like added as Node does before a program
// starts. Without the option the platform's vm is the program's.

import type { ModuleSpec } from "../nodemods.ts";

export const vm: ModuleSpec = {
	names: ["vm"],
	option: "--experimental-vm-modules",
	compiled: /^(vm|internal\/vm)$/,
	started: {
		// setupVmModules() of internal/process/pre_execution. The classes are the platform's: its import() callbacks know them.
		vm(vm, d) {
			const { Module, SourceTextModule, SyntheticModule } = d.lib.require("internal/vm/module") as Record<string, unknown>;
			Object.assign(vm, { Module, SourceTextModule, SyntheticModule });
		},
	},
};
