// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Internal modules, V8's options and what depends on them: node internals.js
"use strict";
const assert = require("node:assert");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

if (process.argv[2] === "exposed") {
	const { internalBinding, primordials } = require("internal/test/binding");
	assert.strictEqual(typeof primordials.ArrayFrom, "function");
	// The modules the public ones are made of.
	assert.strictEqual(require("internal/child_process").ChildProcess, require("child_process").ChildProcess);
	try {
		fs.readFileSync({});
	} catch (e) {
		assert(e instanceof require("internal/errors").codes.ERR_INVALID_ARG_TYPE);
	}
	assert.strictEqual(require("internal/options").getOptionValue("--expose-internals"), true);
	// The guest's files.
	assert.strictEqual(internalBinding("fs").existsSync(__filename), true);
	// Nothing of the host's.
	for (const name of ["worker", "inspector", "wasi"]) assert.throws(() => internalBinding(name), { code: "ERR_UNSUPPORTED_BUILTIN" }, name);
	assert.strictEqual(internalBinding("process_methods").dlopen, undefined);
	return;
}

const run = (...args) => spawnSync(process.execPath, args, { encoding: "utf8" });
const ok = (expected, ...args) => {
	const r = run(...args);
	assert.strictEqual(r.status, 0, `${args.join(" ")}: ${r.stderr}`);
	if (expected !== undefined) assert.strictEqual(r.stdout.trim(), expected, args.join(" "));
};

ok(undefined, "--expose-internals", __filename, "exposed");
assert.match(run("-e", "require('internal/util')").stderr, /Cannot find module 'internal\/util'/);
assert.strictEqual(typeof process.binding("fs").open, "function");

ok("function", "--expose-gc", "-p", "typeof gc");
ok("undefined", "-p", "typeof gc");
// Taken without effect: these functions of V8's can break its memory, and the process is the host's.
ok("1", "--allow-natives-syntax", "-p", "1");
assert.match(run("--allow-natives-syntax", "-p", "%GetOptimizationStatus(() => {})").stderr, /SyntaxError/);
assert.match(run("-p", "require('v8').setFlagsFromString('--allow-natives-syntax'); eval('%GetOptimizationStatus(() => {})')").stderr, /SyntaxError/);
ok("function", "-p", "require('v8').setFlagsFromString('--expose-gc'); typeof require('vm').runInNewContext('gc')");
ok("3", "--stack-trace-limit=3", "-p", "Error.stackTraceLimit");
ok("function undefined", "--experimental-vm-modules", "-p", "typeof require('vm').SourceTextModule + ' ' + typeof ShadowRealm");
ok("undefined", "-p", "typeof require('vm').SourceTextModule");
{
	const depth = "let n = 0; (function f() { n++; f(); }).call";
	const measure = `${depth}; try { (function f() { n++; f(); })(); } catch {} n`;
	const small = Number(run("--stack-size=500", "-p", measure).stdout), big = Number(run("--stack-size=8000", "-p", measure).stdout);
	assert(small > 0 && big > 4 * small, `${small} ${big}`);
	// Too little to start with: it gets what Node needs.
	ok("1", "--stack-size=20", "-p", "1");
}
{
	const r = run("--no-such-option", "-p", "1");
	assert.strictEqual(r.status, 9);
	assert.match(r.stderr, /bad option: --no-such-option/);
}
{
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "heap-"));
	const file = require("node:v8").writeHeapSnapshot(path.join(dir, "a.heapsnapshot"));
	assert(JSON.parse(fs.readFileSync(file, "utf8")).snapshot);
	fs.rmSync(dir, { recursive: true });
}
console.log("internals ok");
