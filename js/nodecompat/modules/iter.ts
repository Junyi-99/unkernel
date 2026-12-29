// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// stream/iter and zlib/iter: Node's own lib/ on the guest (nodemods.ts).
// They work on memory only. What they are made of is the platform's own, as
// the platform's streams have to know the same symbols (Readable's
// Stream.toAsyncStreamable).

import type { ModuleSpec } from "../nodemods.ts";

export const iter: ModuleSpec = {
	names: ["stream/iter", "zlib/iter"],
	option: "--experimental-stream-iter",
	compiled: /^(stream|zlib)\/iter$/,
};
