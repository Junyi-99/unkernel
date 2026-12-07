// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Node's lib/ for nodecompat in the page (?nodecompat=1), as the virtual
// module virtual:unkernel-node-lib: the URL of the JSON that
// js/nodecompat/web/bundle-lib.ts writes from the building Node's own
// sources. Fetched only by a node program's worker.

import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { Plugin } from "vite";

const bundler = path.resolve(import.meta.dirname, "../../js/nodecompat/web/bundle-lib.ts");
const id = "virtual:unkernel-node-lib";
const resolved = `\0${id}`;
const devPath = "/_node/lib.json";

let bundle: Promise<Buffer> | undefined;
const build = (): Promise<Buffer> =>
	(bundle ??= (async () => {
		const dir = await mkdtemp(path.join(tmpdir(), "kw-node-lib-"));
		try {
			const out = path.join(dir, "lib.json");
			await promisify(execFile)(process.execPath, ["--expose-internals", "--no-warnings", bundler, out]);
			return await readFile(out);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	})());

export function nodeLibPlugin(): Plugin {
	return {
		name: "unkernel:node-lib",
		configureServer(server) {
			server.middlewares.use((req, res, next) => {
				if (req.url?.split("?")[0] !== devPath) return next();
				build().then((body) => {
					res.setHeader("content-type", "application/json");
					res.setHeader("cross-origin-embedder-policy", "require-corp");
					res.end(body);
				}, next);
			});
		},
		resolveId: (source) => (source === id ? resolved : null),
		async load(source) {
			if (source !== resolved) return null;
			// From the origin, not a new URL(..., import.meta.url), which Vite would rewrite as a file of the project.
			if (this.environment.mode === "dev") return `export default new URL(${JSON.stringify(devPath)}, location.origin);`;
			const ref = this.emitFile({ type: "asset", name: "node-lib.json", source: await build() });
			return `export default new URL(import.meta.ROLLUP_FILE_URL_${ref}, import.meta.url);`;
		},
	};
}
