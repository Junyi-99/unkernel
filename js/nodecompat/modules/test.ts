// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// node:test and node:test/reporters: Node's own lib/ on the guest (nodemods.ts),
// with the runner of `node --test` and its watch mode, which is also that of
// `node --watch` (internal/main; runtime.ts starts them). Test files run as
// processes of the guest.

import type { ModuleSpec } from "../nodemods.ts";

export const test: ModuleSpec = {
	names: ["test", "test/reporters"],
	// The runner itself, and what it uses that reads files or asks the process: colors for its streams and NODE_DEBUG.
	compiled: /^(test|test\/reporters|internal\/test_runner\/.+|internal\/main\/(test_runner|watch_mode)|internal\/fs\/glob|internal\/util\/(colors|debuglog)|internal\/tty|internal\/watch_mode\/files_watcher)$/,
	started: { "internal/util/debuglog": (debuglog, d) => debuglog.initializeDebugEnv(d.process.env.NODE_DEBUG) },
	replaced: (d, require, internalBinding) => ({
		// The platform's setupCoverageHooks() would have the platform write to files of its own machine.
		"internal/util": (before = d.lib.require("internal/util")) => Object.create(before, {
			setupCoverageHooks: {
				value(dir: string) {
					const profiler = internalBinding("profiler");
					if (!profiler.setCoverageDirectory) {
						d.process.emitWarning("The inspector is disabled, coverage could not be collected", "Warning");
						return "";
					}
					const directory = d.builtin("path").resolve(d.cwd(), dir);
					profiler.setCoverageDirectory(directory);
					profiler.setSourceMapCacheGetter(require("internal/source_map/source_map_cache").sourceMapCacheToObject);
					return directory;
				},
			},
		}),
	}),
	// Where there is no inspector (modules/inspector.ts): none, and not the platform's. v8 has functions of it all the same.
	binding: (name) => (name === "profiler" ? { takeCoverage() {}, stopCoverage() {} } : undefined),
};
