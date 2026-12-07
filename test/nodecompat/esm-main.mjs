// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Copies esm/fixture to a temporary directory (node_modules is spelled
// _node_modules there because of .gitignore) and runs its main.mjs.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const src = path.join(import.meta.dirname, "esm", "fixture");
const dst = fs.mkdtempSync(path.join(os.tmpdir(), "esm-"));
const copy = (from, to) => {
	for (const e of fs.readdirSync(from, { withFileTypes: true })) {
		const t = path.join(to, e.name === "_node_modules" ? "node_modules" : e.name);
		if (e.isDirectory()) {
			fs.mkdirSync(t);
			copy(path.join(from, e.name), t);
		} else fs.copyFileSync(path.join(from, e.name), t);
	}
};
copy(src, dst);
process.chdir(dst);
await import(path.join(dst, "main.mjs"));
