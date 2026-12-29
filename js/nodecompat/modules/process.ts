// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// What the program's `process` and `console` take from Node's own lib/
// (nodemods.ts): the global console, which writes to the program's streams,
// process.emitWarning() and how a warning is printed.

import type { ModuleSpec } from "../nodemods.ts";

export const process: ModuleSpec = {
	names: [],
	compiled: /^internal\/(process\/warning|console\/global)$/,
};
