// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// worker_threads: Node's own lib/ on the guest (nodemods.ts), over the
// platform's worker binding (workers.ts). The message ports themselves
// (internal/worker/io) are the platform's.

import type { ModuleSpec } from "../nodemods.ts";

export const threads: ModuleSpec = {
	names: ["worker_threads"],
	compiled: /^(worker_threads|internal\/worker|internal\/worker\/messaging)$/,
	binding: (name, d) => (name === "worker" ? d.workerBinding(d.lib.internalBinding("worker")) : undefined),
};
