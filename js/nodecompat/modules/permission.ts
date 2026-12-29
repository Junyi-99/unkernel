// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// What process.permission is made of, and lib/ asks before it reaches files
// (lib/internal/process/permission.js), over permission.ts.

import type { ModuleSpec } from "../nodemods.ts";

export const permission: ModuleSpec = {
	names: [],
	compiled: /^internal\/process\/permission$/,
	binding: (name, d) => (name === "permission" ? d.permission : undefined),
};
