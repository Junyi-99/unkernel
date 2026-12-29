// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Junyi-99
// File system calls that wait for another process must not hold up the rest:
// opening, reading and writing a FIFO, and reading a pipe.
"use strict";
const fs = require("fs"), os = require("os"), path = require("path"), assert = require("assert");
const { execFileSync, spawn } = require("child_process");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-wait-"));
const fifo = (name) => {
	const p = path.join(dir, name);
	execFileSync("mkfifo", [p]);
	return p;
};

(async () => {
	const p = fs.promises;
	const a = fifo("a"), b = fifo("b"), c = fifo("c");

	// Both ends in this process: the reader's open waits for the writer's.
	const reading = p.open(a, "r");
	await p.stat(dir);
	const w = await p.open(a, "w");
	const r = await reading;
	const got = r.read(Buffer.alloc(10), 0, 10, null);
	await p.stat(dir);
	await w.write("hello");
	assert.strictEqual((await got).bytesRead, 5);
	console.log("open and read wait: ok");

	// More than a pipe holds.
	const big = Buffer.alloc(1 << 20, "x");
	const writing = p.writeFile(b, big);
	await p.stat(dir);
	assert.strictEqual((await p.readFile(b)).length, big.length);
	await writing;
	console.log("write waits: ok");

	// A synchronous one, and another process at the other end.
	const child = spawn("sh", ["-c", `sleep 0.2; echo from the shell > ${c}`]);
	assert.strictEqual(fs.readFileSync(c, "utf8"), "from the shell\n");
	console.log("readFileSync waits: ok");
	child.on("exit", (code) => console.log("child:", code));

	await r.close();
	await w.close();
	fs.rmSync(dir, { recursive: true });
})();
