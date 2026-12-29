// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Counts what a program asks of the guest's file systems, without a guest: runs the runtime's worker on real Node and answers its
// requests from this computer's own files. A synchronous request is a wait of the program's, so loading modules must take few.
//
//   node test/nodecompat/host/requests.cjs                      a generated program of a few hundred CommonJS modules
//   node test/nodecompat/host/requests.cjs --generate DIR       only write that program
//   node test/nodecompat/host/requests.cjs [-v] PROGRAM ARG...  that program (options of node's before it); -v lists the requests;
//                                                               variables for it alone are in GUEST_ENV, as JSON
const { Worker } = require("node:worker_threads");
const fs = require("node:fs"), path = require("node:path"), os = require("node:os");

const OPS = { 1: "stat", 2: "fstat", 3: "open", 4: "close", 5: "read", 6: "write", 7: "readdir", 8: "mkdir", 9: "rmdir", 10: "unlink", 11: "rename", 12: "readlink", 13: "symlink", 14: "realpath", 15: "chmod", 19: "access", 20: "mkdtemp", 21: "readfile", 22: "writefile" };
/** The program's working directory, which relative paths start from. */
const cwd = process.cwd();

/** An operation of protocol.ts on this computer's files. */
function serve(op, args) {
	const v = Buffer.from(args.buffer, args.byteOffset, args.length);
	let at = 0;
	const u32 = () => v.readUInt32LE((at += 4) - 4), i32 = () => u32() | 0, i64 = () => Number(v.readBigInt64LE((at += 8) - 8));
	const str = () => { const n = u32(); return v.toString("utf8", at, (at += n)); };
	const p = () => path.resolve(cwd, str());
	const num = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
	const stat = (s) => {
		const b = Buffer.alloc(112), ms = (o, t) => { b.writeBigInt64LE(t / 1000000000n, o); b.writeBigInt64LE(t % 1000000000n, o + 8); };
		[s.mode, s.uid, s.gid, s.blksize].forEach((x, i) => b.writeUInt32LE(Number(x), i * 4));
		[s.dev, s.ino, s.nlink, s.rdev, s.size, s.blocks].forEach((x, i) => b.writeBigUInt64LE(x, 16 + i * 8));
		ms(64, s.atimeNs); ms(80, s.mtimeNs); ms(96, s.ctimeNs);
		return b;
	};
	const big = { bigint: true };
	switch (OPS[op]) {
		case "stat": { const f = p(); return stat(v[at] ? fs.statSync(f, big) : fs.lstatSync(f, big)); }
		case "fstat": return stat(fs.fstatSync(i32(), big));
		case "open": return num(fs.openSync(p(), openFlags(u32()), u32()));
		case "close": return fs.closeSync(i32());
		case "read": { const fd = i32(), b = Buffer.alloc(u32()), pos = i64(); return b.subarray(0, fs.readSync(fd, b, 0, b.length, pos < 0 ? null : pos)); }
		case "write": { const fd = i32(), pos = i64(); return num(fs.writeSync(fd, v, at, v.length - at, pos < 0 ? null : pos)); }
		case "readdir": return Buffer.concat(fs.readdirSync(p(), { withFileTypes: true }).map((e) => { const n = Buffer.from(e.name); return Buffer.concat([Buffer.of(e.isDirectory() ? 4 : e.isSymbolicLink() ? 10 : 8), num(n.length), n]); }));
		case "mkdir": return fs.mkdirSync(p(), u32());
		case "rmdir": return fs.rmdirSync(p());
		case "unlink": return fs.unlinkSync(p());
		case "rename": return fs.renameSync(p(), p());
		case "readlink": return Buffer.from(fs.readlinkSync(p()));
		case "symlink": return fs.symlinkSync(str(), p());
		case "realpath": return Buffer.from(fs.realpathSync.native(p()));
		case "chmod": return fs.chmodSync(p(), u32());
		case "access": return fs.accessSync(p(), i32());
		case "mkdtemp": return Buffer.from(fs.mkdtempSync(p().replace(/XXXXXX$/, "")));
		case "readfile": return fs.readFileSync(p());
		case "writefile": { const f = p(), flags = openFlags(u32()), mode = u32(); return fs.writeFileSync(f, v.subarray(at), { flag: flags, mode }); }
	}
	throw Object.assign(new Error(`op ${op}`), { errno: -38 });
}
/** The flags of the guest's arm64 that a program here may use, as this computer's. */
const openFlags = (f) => (f & 0o3777) | (f & 0o2000 ? fs.constants.O_APPEND : 0) | (f & 0o40000 ? fs.constants.O_DIRECTORY : 0);
function answer(op, args) {
	try {
		return [0, serve(op, args) ?? Buffer.alloc(0)];
	} catch (e) {
		return [e.errno ? -e.errno : 5, Buffer.alloc(0)];
	}
}

function run(argv, { verbose = false, quiet = false } = {}) {
	const count = { waits: 0, requests: 0, async: 0, code: undefined, ms: 0, stdout: "", stderr: "" };
	const sab = new SharedArrayBuffer(16 + (1 << 20)), ctl = new Int32Array(sab, 0, 4), stash = new Map();
	const w = new Worker(path.join(__dirname, "../../../js/nodecompat/worker-node.ts"), { execArgv: ["--expose-internals"] });
	const say = (kind, all) => {
		if (!verbose) return;
		console.error(kind, all.map(([op, a]) => { const n = Buffer.from(a).readUInt32LE(0); return `${OPS[op] ?? op}${n && n < a.length ? ` ${Buffer.from(a).toString("utf8", 4, 4 + n)}` : ""}`; }).join(" | "));
	};
	const reply = (id, errno, data) => {
		ctl[1] = errno;
		ctl[2] = data.length;
		if (data.length <= 1 << 20) new Uint8Array(sab, 16).set(data);
		else stash.set(id, data);
		ctl[3] = +(data.length > 1 << 20);
		Atomics.store(ctl, 0, 1);
		Atomics.notify(ctl, 0);
	};
	const later = (r) => { count.async++; say("async", [[r.op, r.args]]); const [errno, data] = answer(r.op, r.args); w.postMessage({ t: "fsres", id: r.id, errno, data: new Uint8Array(data) }); };
	let from;
	return new Promise((done) => {
		w.on("message", (m) => {
			if (m.t === "fs" && m.sync) {
				count.waits++; count.requests++;
				say("wait", [[m.op, m.args]]);
				reply(m.id, ...answer(m.op, m.args));
			} else if (m.t === "fs") later(m);
			else if (m.t === "fsbatch") m.requests.forEach(later);
			else if (m.t === "fsmany") {
				count.waits++; count.requests += m.requests.length;
				say("wait", m.requests);
				reply(m.id, 0, Buffer.concat(m.requests.flatMap(([op, a]) => { const [e, d] = answer(op, a), h = Buffer.alloc(8); h.writeUInt32LE(e); h.writeUInt32LE(d.length, 4); return [h, d]; })));
			} else if (m.t === "fetch") {
				new Uint8Array(m.sab, 8).set(stash.get(m.id));
				Atomics.store(new Int32Array(m.sab, 0, 1), 0, 1);
				Atomics.notify(new Int32Array(m.sab, 0, 1), 0);
			} else if (m.t === "out") {
				count[m.fd === 2 ? "stderr" : "stdout"] += Buffer.from(m.data);
				if (!quiet) (m.fd === 2 ? process.stderr : process.stdout).write(m.data);
			} else if (m.t === "stdin") w.postMessage({ t: "stdin", data: null });
			else if (m.t === "exit") count.code = m.code;
		});
		w.on("error", (e) => console.error("the worker failed:", e));
		w.on("exit", (c) => { count.code ??= c; count.ms = Math.round(performance.now() - from); done(count); });
		// As with the worker that waits for its program (node.ts): what it loads by itself is not counted.
		w.once("online", () => setTimeout(() => {
			from = performance.now();
			w.postMessage({ t: "init", argv, env: { ...process.env, NODE_OPTIONS: "", ...JSON.parse(process.env.GUEST_ENV ?? "{}") }, cwd, pid: 4242, uid: process.getuid(), gid: process.getgid(), isTTY: { stdin: false, stdout: false, stderr: false }, rows: 24, cols: 80, sab, svc: false });
		}, 400));
	});
}

/** A program like those that tools are: packages in node_modules, some with ones of their own, that require each other and their own files. */
function generate(root) {
	const put = (f, text) => { f = path.join(root, f); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
	const N = 60;
	const nested = (i) => i % 10 === 9;
	const nameOf = (i) => (i % 7 === 3 ? `@scope/pkg${i}` : `pkg${i}`);
	const dirOf = (i) => `${nested(i) ? `${dirOf(i - 1)}/` : ""}node_modules/${nameOf(i)}`;
	for (let i = 0; i < N; i++) {
		const dir = dirOf(i), name = nameOf(i);
		const main = ["index.js", "./lib/main", "lib/main.js", "./lib"][i % 4];
		put(`${dir}/package.json`, JSON.stringify({ name, version: "1.0.0", ...(i % 5 === 2 ? { exports: { ".": { import: "./none.mjs", require: "./lib/main.js" }, "./package.json": "./package.json" } } : i % 4 ? { main } : {}) }));
		const deps = [];
		for (const j of [i * 2 + 1, i * 2 + 2, i + 7]) if (j < N && !nested(j)) deps.push(nameOf(j));
		if (nested(i + 1)) deps.push(nameOf(i + 1));
		const body = `${deps.map((d) => `require("${d}");`).join("\n")}\nexports.name = "${name}";\n`;
		put(`${dir}/lib/main.js`, `const a = require("./a"), b = require("./b.js"), u = require("../util");\n${body}`);
		put(`${dir}/lib/index.js`, `module.exports = require("./main");\n`);
		put(`${dir}/index.js`, `module.exports = require("./lib/main");\n`);
		put(`${dir}/lib/a.js`, `const path = require("path"); exports.v = require("../package.json").version; require("./b"); require("../util/c");\n`);
		put(`${dir}/lib/b.js`, `exports.b = require("../util").n; require("node:fs");\n`);
		put(`${dir}/util/index.js`, `exports.n = ${i}; exports.c = require("./c");\n`);
		put(`${dir}/util/c.js`, `exports.data = require("./data");\n`);
		put(`${dir}/util/data.json`, `{"i":${i}}`);
	}
	put("app/main.js", `let n = 0;\n${Array.from({ length: 12 }, (_, i) => `n += require("./src/m${i}").n;`).join("\n")}\nrequire("./src");\nconsole.log(n, Object.keys(require.cache ?? {}).length);\n`);
	for (let i = 0; i < 12; i++) put(`app/src/m${i}.js`, `exports.n = ${i}; require("./shared"); require("${nameOf(nested(i * 4) ? 1 : i * 4)}");\n`);
	put("app/src/shared.js", `require("../package.json");\n`);
	put("app/src/index.js", `require("./m1"); require("../src/m2");\n`);
	put("app/package.json", `{"name":"app"}`);
	return path.join(root, "app/main.js");
}

(async () => {
	if (process.argv[2] === "--generate") return console.log(generate(process.argv[3]));
	const args = process.argv.slice(2), verbose = args[0] === "-v";
	if (verbose) args.shift();
	const root = args.length ? undefined : fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "requests-")));
	const c = await run(root ? [generate(root)] : args, { verbose });
	console.error(`${c.waits} waits, ${c.requests} requests in them, ${c.async} asynchronous; exit ${c.code}, ${c.ms} ms`);
	if (root) fs.rmSync(root, { recursive: true });
	if (!root) process.exitCode = c.code;
})();
