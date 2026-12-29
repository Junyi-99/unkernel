// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Node's lib/ for nodecompat in the page (?nodecompat=1), as the virtual
// module virtual:unkernel-node-lib: the URLs of the files that
// js/nodecompat/web/bundle-lib.ts writes, from the building Node's own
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
const devPath = "/_node/";
/** nodeCommand()'s `lib` option: the files by what they are. */
const FILES = { lib: "lib.json", more: "lib-more.json", types: "amaro.js", tls: "kwtls.bin", native: "node.wasm" };
type Files = Record<string, Buffer>;

let bundle: Promise<Files> | undefined;
const build = (): Promise<Files> =>
	(bundle ??= (async () => {
		const dir = await mkdtemp(path.join(tmpdir(), "kw-node-lib-"));
		try {
			await promisify(execFile)(process.execPath, ["--expose-internals", "--no-warnings", bundler, dir]);
			return Object.fromEntries(await Promise.all(Object.values(FILES).map(async (f) => [f, await readFile(path.join(dir, f))] as const)));
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	})());

export function nodeLibPlugin(): Plugin {
	return {
		name: "unkernel:node-lib",
		configureServer(server) {
			server.middlewares.use((req, res, next) => {
				const file = Object.values(FILES).find((f) => req.url?.split("?")[0] === devPath + f);
				if (!file) return next();
				build().then((files) => {
					res.setHeader("content-type", file.endsWith(".json") ? "application/json" : "application/octet-stream");
					res.setHeader("cross-origin-embedder-policy", "require-corp");
					res.end(files[file]);
				}, next);
			});
		},
		resolveId: (source) => (source === id ? resolved : null),
		async load(source) {
			if (source !== resolved) return null;
			// From the origin, not a new URL(..., import.meta.url), which Vite would rewrite as a file of the project.
			const urls = this.environment.mode === "dev"
				? Object.entries(FILES).map(([k, f]) => `${k}: new URL(${JSON.stringify(devPath + f)}, location.origin)`)
				: await build().then((files) => Object.entries(FILES).map(([k, f]) => {
					const ref = this.emitFile({ type: "asset", name: `node-${f}`, source: files[f]! });
					return `${k}: new URL(import.meta.ROLLUP_FILE_URL_${ref}, import.meta.url)`;
				}));
			return `export default { ${urls.join(", ")} };`;
		},
	};
}
