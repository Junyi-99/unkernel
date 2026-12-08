// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A child given the program's open files as its stdio. The output is the same
// on Node and nodecompat.
const fs = require("node:fs");
const { spawn, spawnSync, execSync, execFileSync } = require("node:child_process");

const dir = fs.mkdtempSync("/tmp/cp-fd-");
const at = (name) => `${dir}/${name}`;
const text = (name) => JSON.stringify(fs.readFileSync(at(name), "utf8"));
const done = (child) => new Promise((resolve) => child.on("close", (code, signal) => resolve(code ?? signal)));
const sh = (script, stdio, options) => spawn("/bin/sh", ["-c", script], { stdio, ...options });

async function main() {
	// One file for both outputs: they share its offset, so nothing is overwritten.
	let fd = fs.openSync(at("both"), "w");
	let child = sh("echo out; echo err >&2; echo again", ["ignore", fd, fd]);
	console.log("streams", child.stdin, child.stdout, child.stderr, child.stdio.length);
	fs.closeSync(fd); // the child has its own
	console.log("both", await done(child), text("both"));

	// Appending, as one process after another does.
	fd = fs.openSync(at("both"), "a");
	console.log("append", await done(sh("echo more", ["ignore", fd, "ignore"])), text("both"));
	fs.closeSync(fd);

	// Numeric flags from fs.constants, in a detached child.
	const c = fs.constants;
	fd = fs.openSync(at("flags"), c.O_WRONLY | c.O_CREAT | c.O_APPEND | c.O_NOFOLLOW, 0o600);
	console.log("detached", await done(sh("echo detached", ["pipe", fd, fd], { detached: true })), text("flags"));
	fs.closeSync(fd);

	// A file as stdin.
	fs.writeFileSync(at("in"), "from a file\n");
	fd = fs.openSync(at("in"), "r");
	child = sh("cat", [fd, "pipe", "pipe"]);
	let got = "";
	child.stdout.on("data", (d) => (got += d));
	console.log("stdin", await done(child), JSON.stringify(got), child.stdin);
	fs.closeSync(fd);

	// A FileHandle and process.stderr in place of stdout.
	const handle = await fs.promises.open(at("handle"), "w");
	console.log("handle", await done(sh("echo through a handle", ["ignore", handle, "ignore"])), text("handle"));
	await handle.close();
	console.log("to stderr", await done(sh("echo to stderr >/dev/null", ["ignore", process.stderr, "ignore"])));

	// Descriptors beyond 2.
	fd = fs.openSync(at("three"), "w");
	console.log("fd 3", await done(sh("echo three >&3; echo five >&5", ["ignore", "ignore", "ignore", fd, "ignore", fd])), text("three"));
	fs.closeSync(fd);

	// The synchronous forms.
	fd = fs.openSync(at("sync"), "w");
	const r = spawnSync("/bin/sh", ["-c", "echo one; echo two >&2"], { stdio: ["ignore", fd, "pipe"], encoding: "utf8" });
	console.log("spawnSync", r.status, r.stdout, JSON.stringify(r.stderr));
	console.log("execSync", execSync("echo three", { stdio: ["ignore", fd, "pipe"] }));
	console.log("execFileSync", execFileSync("echo", ["four"], { stdio: ["ignore", fd, "ignore"] }));
	console.log("sync", text("sync"));
	fs.closeSync(fd);

	// A descriptor that is not open.
	for (const run of [() => spawn("true", [], { stdio: ["ignore", 987, "ignore"] }), () => spawnSync("true", [], { stdio: ["ignore", 987, "ignore"] }).error]) {
		try {
			const e = run();
			console.log("bad fd", e?.code ?? "no error");
		} catch (e) {
			console.log("bad fd threw", e.code);
		}
	}
	fs.rmSync(dir, { recursive: true, force: true });
}

main();
