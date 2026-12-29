// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// node:trace_events: lib/trace_events.js over traceevents.ts, and the modules
// of lib/ that trace.

import type { ModuleSpec } from "../nodemods.ts";

export const trace: ModuleSpec = {
	names: ["trace_events"],
	compiled: /^(trace_events|internal\/trace_events_async_hooks)$/,
	binding: (name, d, _, internalBinding) => (name === "trace_events" ? d.traceBinding(internalBinding) : undefined),
};

/**
 * The console, http and debuglog() trace by the binding they were loaded with: they are the program's own only where
 * its command line asks for tracing, and are not in the log of a program that starts it later.
 */
export const traced: ModuleSpec = {
	names: [],
	option: "--trace-event-categories",
	compiled: /^internal\/(console\/constructor|http|util\/debuglog)$/,
};
