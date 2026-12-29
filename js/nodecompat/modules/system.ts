// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// os and tty, and what the program's `process` is made with: Node's own lib/
// on the guest's process (processbinding.ts, stdio.ts). And sea, which says
// that the program is not part of an executable.

import type { ModuleSpec } from "../nodemods.ts";

export const system: ModuleSpec = {
	names: ["os", "tty", "sea"],
	compiled: /^(os|sea|internal\/process\/(per_thread|signal|finalization|report))$/,
	native: true,
	replaced: (d) => ({ tty: () => d.system().tty() }),
	binding: (name, d) => d.system().binding(name),
};
