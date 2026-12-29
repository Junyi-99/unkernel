// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The built-in modules made by nodemods.ts.

import type { ModuleSpec } from "../nodemods.ts";
import { cluster } from "./cluster.ts";
import { dgram } from "./dgram.ts";
import { domain } from "./domain.ts";
import { http2 } from "./http2.ts";
import { inspector } from "./inspector.ts";
import { iter } from "./iter.ts";
import { net } from "./net.ts";
import { permission } from "./permission.ts";
import { process } from "./process.ts";
import { repl } from "./repl.ts";
import { system } from "./system.ts";
import { test } from "./test.ts";
import { threads } from "./threads.ts";
import { trace, traced } from "./trace.ts";
import { v8 } from "./v8.ts";
import { vm } from "./vm.ts";

/** The first that gives a binding is asked: system has all of process_methods, process a part for where there is no other. */
export const MODULES: readonly ModuleSpec[] = [system, cluster, dgram, domain, http2, inspector, iter, net, permission, process, repl, test, threads, trace, traced, v8, vm];
