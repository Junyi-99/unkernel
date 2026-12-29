// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The built-in modules made by nodemods.ts.

import type { ModuleSpec } from "../nodemods.ts";
import { cluster } from "./cluster.ts";
import { dgram } from "./dgram.ts";
import { domain } from "./domain.ts";
import { http2 } from "./http2.ts";
import { iter } from "./iter.ts";
import { net } from "./net.ts";
import { permission } from "./permission.ts";
import { process } from "./process.ts";
import { repl } from "./repl.ts";
import { test } from "./test.ts";
import { threads } from "./threads.ts";
import { trace, traced } from "./trace.ts";

export const MODULES: readonly ModuleSpec[] = [cluster, dgram, domain, http2, iter, net, permission, process, repl, test, threads, trace, traced];
