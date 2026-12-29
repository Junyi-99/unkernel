// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// cluster: Node's own lib/ on the guest (nodemods.ts). A worker is a guest
// process made by the guest's child_process.fork, and lib/net.js asks it for
// its servers' sockets (runtime.ts sets a worker up at its start).

import type { ModuleSpec } from "../nodemods.ts";

export const cluster: ModuleSpec = {
	names: ["cluster"],
	compiled: /^(cluster|internal\/cluster\/.*)$/,
	// net and dgram ask it at the first listen() or bind() whether this is a worker, which has it loaded from the start.
	unloaded: { cluster: { isPrimary: true, isMaster: true, isWorker: false } },
};
