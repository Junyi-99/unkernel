// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Write what worker-web.ts loads, as JSON: the running Node's lib/ sources,
// and the guest's TLS client (kwtls.zig, built for aarch64 with $ZIG or the
// repository's Zig; without one, TLS is not there).
//   node --expose-internals js/nodecompat/web/bundle-lib.ts OUT.json

import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { internalBinding } = require("internal/test/binding");
const natives = internalBinding("builtins").natives as Record<string, string>;
// Of the vendored packages, what is loaded here: minimatch (path.matchesGlob) and acorn (esm.ts).
const sources = Object.fromEntries(Object.entries(natives).filter(([id]) => !id.startsWith("internal/deps/") || /^internal\/deps\/(minimatch|acorn\/acorn)\//.test(id)));
const out = process.argv[2];
if (!out) throw new Error("usage: bundle-lib.ts OUT.json");

function buildTls(): string | undefined {
	const vendored = path.resolve(import.meta.dirname, "../../../vendor/toolchain/zig-dl/zig-x86_64-linux-0.16.0/zig");
	const zig = process.env.ZIG || (existsSync(vendored) ? vendored : "zig");
	const dir = mkdtempSync(path.join(tmpdir(), "kwtls-"));
	try {
		const bin = path.join(dir, "kwtls");
		execFileSync(zig, ["build-exe", path.join(import.meta.dirname, "kwtls.zig"), "-target", "aarch64-linux-musl", "-mcpu=generic+aes+sha2",
			"-O", "ReleaseFast", "-fstrip", `-femit-bin=${bin}`], { stdio: ["ignore", "ignore", "pipe"] });
		return readFileSync(bin).toString("base64");
	} catch (e) {
		console.error(`[nodecompat] built without TLS: ${(e as Error).message.split("\n")[0]}`);
		return undefined;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

writeFileSync(out, JSON.stringify({ version: process.version, versions: process.versions, sources, kwtls: buildTls() }));
