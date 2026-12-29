// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// node:test and node:test/reporters: Node's own lib/ on the guest (nodemods.ts).

import type { ModuleSpec } from "../nodemods.ts";

export const test: ModuleSpec = { names: [], compiled: /^$/ };
