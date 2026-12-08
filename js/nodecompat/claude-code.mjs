// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Installs a Claude Code release that ships only as a Bun executable so that
// the guest's `node` (nodecompat) can run it: run it in the guest,
//
//	node claude-code.mjs
//
// It downloads the release from npm, takes its JavaScript out of the
// executable, rewrites what Node lacks, and fetches what stands in for Bun.
// Nothing of Anthropic's or of others is kept here: it all comes to the user's
// own disk, under Anthropic's terms for Claude Code
// (https://code.claude.com/docs/en/legal-and-compliance).
//
// The stand-ins are those of FreeBSD's misc/claude-code port, which does the
// same for FreeBSD: its bun-polyfill.cjs and the packages it needs, and the
// Bun.ant.CellSegmenter of 0Chencc/clawgod (GPL-3.0), that one file. Both are
// pinned, as is the release: another one needs the rewrites checked again.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const VERSION = "2.1.332";
const RELEASE = {
	url: `https://registry.npmjs.org/@anthropic-ai/claude-code-linux-arm64-musl/-/claude-code-linux-arm64-musl-${VERSION}.tgz`,
	sha512: "jdjkkJLfAQ9M1HbT05tZHQpGNZUEPUebYwW/xpiMypZddB0lNlHlB9mXfOVV/UUPO0JCghj1NSQjxhhJc4L4CA==",
};
const PORT = "https://raw.githubusercontent.com/freebsd/freebsd-ports/15c9b61390e7ddbaaa313b355b8ca410fda0fc46/misc/claude-code/files";
const STAND_INS = [
	["bun-polyfill.cjs", `${PORT}/bun-polyfill.cjs`, "929a43dba1399ba68c02a0ff3eb6bda2b767f5557f33875559b8bfafe17c4dd4"],
	["package.json", `${PORT}/packagejsons/package.json`, "1db281f93fad429bb2284be43af048dc7758383dd9ec7bf7c28d534704915c8c"],
	["package-lock.json", `${PORT}/packagejsons/package-lock.json`, "f6aa9666cd0def43bfe7f973b8bfae25c87161bb4660445481b277565f8f5af0"],
	["bun-ant-shim.cjs", "https://raw.githubusercontent.com/0Chencc/clawgod/f9d2dcde3d2977f9015c9a7002b427b8453e8536/src/shared/bun-ant-shim.cjs", "de46cc7f501e33251d56e192281753ea377530d2e02d12453a7f8d588685ddfc"],
];

const home = os.homedir();
const dir = path.join(home, ".local/share/claude-code", VERSION);
const work = `${dir}.tmp`;

const say = (text) => console.log(`claude-code: ${text}`);
const run = (command, args, options) => {
	const r = spawnSync(command, args, { stdio: "inherit", ...options });
	if (r.status !== 0) throw new Error(`${command} ${args.join(" ")} failed (${r.error?.message ?? r.status})`);
	return r;
};
const download = (url, file) => run("curl", ["-fL", "--retry", "3", "--progress-bar", "-o", file, url]);

/** The files embedded in a Bun executable: the table at the end of its .bun section. */
function* embedded(file) {
	const fd = fs.openSync(file, "r");
	const read = (at, length) => {
		const b = Buffer.alloc(length);
		for (let done = 0; done < length;) {
			const n = fs.readSync(fd, b, done, Math.min(length - done, 1 << 20), at + done);
			if (n <= 0) throw new Error(`${file}: short read`);
			done += n;
		}
		return b;
	};
	const word = (b, at) => Number(b.readBigUInt64LE(at));
	const elf = read(0, 64);
	const entry = elf.readUInt16LE(58), count = elf.readUInt16LE(60);
	const headers = read(word(elf, 40), entry * count);
	const namesAt = elf.readUInt16LE(62) * entry;
	const names = read(word(headers, namesAt + 24), word(headers, namesAt + 32));
	let section;
	for (let i = 0; i < count; i++) {
		const name = headers.readUInt32LE(i * entry);
		if (names.toString("latin1", name, names.indexOf(0, name)) === ".bun") section = { at: word(headers, i * entry + 24) };
	}
	if (!section) throw new Error(`${file}: no .bun section`);
	const data = read(section.at + 8, word(read(section.at, 8), 0));
	fs.closeSync(fd);
	const trailer = "\n---- Bun! ----\n";
	if (data.toString("latin1", data.length - trailer.length) !== trailer) throw new Error(`${file}: not the Bun layout this knows`);
	const offsets = data.length - trailer.length - 32;
	const table = data.readUInt32LE(offsets + 8), length = data.readUInt32LE(offsets + 12);
	const slice = (at) => data.subarray(data.readUInt32LE(at), data.readUInt32LE(at) + data.readUInt32LE(at + 4));
	const record = [52, 36].find((size) => length % size === 0 && data.readUInt32LE(table + size + 4) - 1 < 4096);
	if (!record) throw new Error(`${file}: unknown module records`);
	for (let at = table; at < table + length; at += record) yield { name: slice(at).toString(), contents: slice(at + 8) };
}

/** Replaces in exactly one place of the tree, or fails: the release is not the one the rewrite was made for. */
function once(files, pattern, replacement, what) {
	const found = files.filter((f) => pattern.test(f.text));
	if (found.length !== 1 || found[0].text.match(new RegExp(pattern, "g")).length !== 1) throw new Error(`expected ${what} exactly once, found it in ${found.length} files`);
	found[0].text = found[0].text.replace(pattern, replacement);
}

function unpack(binary) {
	const files = [];
	for (const { name, contents } of embedded(binary)) {
		let relative = name.replace(/^\/\$bunfs\/root\//, "");
		// Native addons (clipboard, audio): the bundle copes without them.
		if (relative.endsWith(".node")) continue;
		if (path.isAbsolute(relative) || relative.split("/").includes("..")) throw new Error(`unexpected path ${name}`);
		if (relative === "cli") relative = "cli.js";
		const zstd = contents.length >= 4 && contents.readUInt32LE(0) === 0xfd2fb528;
		if (!zstd && /\.(js|md|txt)$/.test(relative)) {
			const text = contents.toString("latin1")
				.replace(/\/*\$bunfs\/root\/*/g, `${dir}/`)
				.replaceAll("import.meta.require", "globalThis.__bunRequire")
				.replace(/import\.meta\.dir\b/g, "import.meta.dirname");
			files.push({ relative, text });
		} else files.push({ relative, contents });
	}
	const scripts = files.filter((f) => f.text !== undefined && f.relative.endsWith(".js"));
	// Built-in plugins take their hooks module from the executable, or from sources a release does not carry.
	once(scripts, /=\(([\w$]+),([\w$]+),([\w$]+)\)=>[\w$]+\(\)\?([\w$]+)\(([\w$]+),([\w$]+)\(\),([\w$]+)\):\{module:[\w$]+,folder:[\w$]+\}/,
		"=($1,$2,$3)=>$4($5,$6(),$7)", "the built-in hooks module helper");
	// The shell's grep and find become the executable under another name, which node cannot be.
	once(scripts, /function ([\w$]+)\(\)\{if\(![\w$]+\([^()]*\)\)return!1;if\([\w$]+\(\)\)return!1;return [\w$]+\.CLAUDE_CODE_ENTRYPOINT!=="local-agent"\}/,
		"function $1(){return!1}", "the shell search tools' gate");
	const cli = scripts.find((f) => f.relative === "cli.js");
	cli.text = `import "./bun-polyfill.cjs";import "./kw-extra.cjs";\n${cli.text}`;
	say(`writing ${files.length} files`);
	const made = new Set();
	for (const f of files) {
		const to = path.join(work, f.relative);
		const parent = path.dirname(to);
		if (!made.has(parent)) fs.mkdirSync(parent, { recursive: true }), made.add(parent);
		fs.writeFileSync(to, f.contents ?? Buffer.from(f.text, "latin1"));
	}
}

/** What the port's stand-in takes from Node and nodecompat may not have. */
const EXTRA = `"use strict";
const zlib = require("zlib");
const { spawnSync } = require("child_process");
const fs = require("fs");
// The transcript is not saved whole without statfs, which nodecompat lacks: ask the guest's stat.
try {
	fs.statfsSync("/");
} catch {
	fs.statfsSync = (path) => {
		const r = spawnSync("stat", ["-f", "-c", "%t %s %b %f %a %c %d", String(path)], { encoding: "utf8" });
		if (r.status !== 0) throw Object.assign(new Error("ENOENT: statfs '" + path + "'"), { code: "ENOENT" });
		const [type, bsize, blocks, bfree, bavail, files, ffree] = r.stdout.trim().split(" ").map((n, i) => parseInt(n, i === 0 ? 16 : 10));
		return { type, bsize, frsize: bsize, blocks, bfree, bavail, files, ffree };
	};
	fs.promises.statfs = async (path) => fs.statfsSync(path);
	fs.statfs = (path, options, callback = options) => fs.promises.statfs(path).then((r) => callback(null, r), callback);
}
Bun.gzipSync ??= (data, options) => zlib.gzipSync(data, options);
// An empty Zstd frame: whether this node can decompress.
try {
	zlib.zstdDecompressSync(Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x20, 0, 1, 0, 0]));
} catch {
	Bun.zstdDecompressSync = (data) => {
		const r = spawnSync("zstd", ["-dqc"], { input: Buffer.from(data), maxBuffer: 1 << 28 });
		if (r.status !== 0) throw new Error("zstd: " + (r.error?.message ?? r.stderr));
		return r.stdout;
	};
	Bun.zstdDecompress = async (data) => Bun.zstdDecompressSync(data);
}
`;

const missing = ["curl", "rg", "zstd", "bash"].filter((c) => spawnSync("/bin/sh", ["-c", `command -v ${c}`]).status !== 0);
if (missing.length) {
	// ripgrep is in Alpine's community repository, which the unkernel image names apart.
	const more = fs.existsSync("/etc/kw-apk-lazy") ? fs.readFileSync("/etc/kw-apk-lazy", "utf8").split("\n").filter((l) => l.startsWith("http")) : [];
	run("sudo", ["apk", "add", "-U", ...more.flatMap((r) => ["--repository", r]), ...missing.map((c) => (c === "rg" ? "ripgrep" : c))]);
}

fs.rmSync(work, { recursive: true, force: true });
fs.mkdirSync(work, { recursive: true });
const archive = path.join(work, "release.tgz");
say(`downloading Claude Code ${VERSION}`);
download(RELEASE.url, archive);
const sum = run("sha512sum", [archive], { stdio: "pipe" }).stdout.toString().split(" ")[0];
if (sum !== Buffer.from(RELEASE.sha512, "base64").toString("hex")) throw new Error("the release's checksum is wrong");
say("unpacking");
run("tar", ["-xzf", archive, "-C", work, "package/claude"]);
fs.rmSync(archive);
unpack(path.join(work, "package/claude"));
fs.rmSync(path.join(work, "package"), { recursive: true });

say("fetching the stand-ins for Bun");
for (const [name, url, sha256] of STAND_INS) {
	const to = path.join(work, name);
	download(url, to);
	if (createHash("sha256").update(fs.readFileSync(to)).digest("hex") !== sha256) throw new Error(`${name}: wrong checksum`);
}
fs.writeFileSync(path.join(work, "kw-extra.cjs"), EXTRA);
// The lock says which; the package.json also names the tree's .js files ES modules.
run("npm", ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: work });
const manifest = JSON.parse(fs.readFileSync(path.join(work, "package.json"), "utf8"));
fs.writeFileSync(path.join(work, "package.json"), JSON.stringify({ ...manifest, type: "module" }));

fs.rmSync(dir, { recursive: true, force: true });
fs.renameSync(work, dir);
const bin = path.join(home, ".local/bin/claude");
fs.mkdirSync(path.dirname(bin), { recursive: true });
fs.rmSync(bin, { force: true });
fs.writeFileSync(bin, `#!/bin/sh
# Claude Code ${VERSION} on the guest's node (claude-code.mjs). Updating replaces it with the executable: off.
export DISABLE_AUTOUPDATER=\${DISABLE_AUTOUPDATER:-1}
export USE_BUILTIN_RIPGREP=false
export SHELL=/bin/bash
# nodecompat's node, not one installed in the guest, which would run emulated.
node=/run/kw/bin/node
[ -x \$node ] || node=node
exec \$node ${dir}/cli.js "$@"
`, { mode: 0o755 });
// A page closed now would otherwise leave the last files empty.
run("sync", []);
say(`installed ${bin}`);
