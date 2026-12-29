// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// domain: Node's own lib/ on the guest (nodemods.ts).

import type { ModuleSpec } from "../nodemods.ts";

export const domain: ModuleSpec = { names: ["domain"], compiled: /^domain$/ };
