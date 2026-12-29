// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// worker_threads: run unchanged under real Node and as the guest's node. The program is the worker too (isMainThread tells).
const wt = require("worker_threads");
const fs = require("fs"), os = require("os"), path = require("path");
const { Worker, isMainThread, parentPort, workerData, threadId, MessageChannel, BroadcastChannel, receiveMessageOnPort } = wt;

if (!isMainThread) {
	const { mode } = workerData;
	if (mode === "echo") {
		parentPort.on("message", (m) => {
			if (m === "close") parentPort.close();
			else parentPort.postMessage({ echo: m, tid: threadId > 0, argv: process.argv.slice(2), foo: process.env.FOO ?? null });
		});
		parentPort.postMessage("ready");
	} else if (mode === "fs") {
		// the guest's file system, from a worker: sync and async
		const f = workerData.file;
		const a = fs.readFileSync(f, "utf8");
		fs.writeFileSync(f + ".out", a.toUpperCase());
		fs.promises.readdir(path.dirname(f)).then((l) => parentPort.postMessage({ a, listed: l.sort(), cwd: process.cwd() === workerData.cwd }));
	} else if (mode === "shared") {
		const ia = new Int32Array(workerData.sab);
		for (let i = 0; i < 1000; i++) Atomics.add(ia, 0, 1);
		Atomics.store(ia, 1, 1);
		Atomics.notify(ia, 1);
	} else if (mode === "transfer") {
		parentPort.once("message", (buf) => { parentPort.postMessage({ len: buf.byteLength, first: new Uint8Array(buf)[0] }); });
	} else if (mode === "port") {
		workerData.port.on("message", (m) => { workerData.port.postMessage(`got ${m}`); workerData.port.close(); });
	} else if (mode === "throw") {
		throw new TypeError("worker-threw");
	} else if (mode === "reject") {
		Promise.reject(new RangeError("worker-rejected"));
	} else if (mode === "exit") {
		process.on("exit", (c) => parentPort.postMessage(`exit event ${c}`));
		process.exit(7);
	} else if (mode === "exitcode") {
		process.exitCode = 5;
	} else if (mode === "slow") {
		setTimeout(() => { fs.writeFileSync(workerData.file, "slow-done"); }, 100);
	} else if (mode === "stdio") {
		console.log("hello from worker stdout");
		console.error("hello from worker stderr");
		process.stdout.write("raw out\n");
	} else if (mode === "stdin") {
		process.stdin.setEncoding("utf8");
		let s = "";
		process.stdin.on("data", (d) => (s += d));
		process.stdin.on("end", () => console.log("worker read stdin:", JSON.stringify(s)));
	} else if (mode === "nested") {
		const w = new Worker(__filename, { workerData: { mode: "echo" }, argv: ["inner"] });
		w.on("message", (m) => {
			if (m === "ready") w.postMessage("ping");
			else { parentPort.postMessage({ nested: m, depth: workerData.depth, tid: threadId }); w.postMessage("close"); }
		});
	} else if (mode === "sync-fs-while-parent-blocked") {
		fs.writeFileSync(workerData.file, "written by worker " + fs.readFileSync(workerData.file, "utf8"));
		const ia = new Int32Array(workerData.sab);
		Atomics.store(ia, 0, 1);
		Atomics.notify(ia, 0);
	} else if (mode === "answers") {
		const ia = new Int32Array(workerData.sab), { port } = workerData;
		const all = [new Uint8Array(3).fill(1), new Uint8Array(400000).fill(2), "x".repeat(3e6)];
		const next = (i) => {
			port.postMessage(all[i], typeof all[i] === "string" ? [] : [all[i].buffer]);
			Atomics.store(ia, 0, i + 1);
			Atomics.notify(ia, 0);
			if (i + 1 < all.length) Atomics.wait(ia, 1, i, 20000), next(i + 1);
		};
		next(0);
	} else if (mode === "broadcast") {
		const bc = new BroadcastChannel("nc-test");
		bc.onmessage = (e) => { parentPort.postMessage(`bc ${e.data}`); bc.close(); };
		parentPort.postMessage("subscribed");
	} else if (mode === "require") {
		const m = require(path.join(workerData.dir, "dep.js"));
		parentPort.postMessage({ m, main: require.main === module, isMain: isMainThread, file: path.basename(__filename) });
	} else if (mode === "env") {
		process.env.WORKER_ONLY = "1";
		parentPort.postMessage({ foo: process.env.FOO ?? null, only: process.env.WORKER_ONLY });
	} else if (mode === "loop") {
		setInterval(() => {}, 1000); // never ends by itself: the parent terminates it
		parentPort.postMessage("looping");
	}
	return;
}

const log = (...v) => console.log(...v.map((x) => (typeof x === "string" ? x : x === undefined ? "undefined" : JSON.stringify(x))));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wk-"));
// Asked for before anything else is waited for: a worker may be gone by the time its message is dealt with.
const events = (w) => new Promise((res) => { const ev = []; w.on("error", (e) => ev.push(["error", e.name, e.message.replace(dir, "<dir>")])); w.on("exit", (c) => { ev.push(["exit", c]); res(ev); }); });
const once = (w, e) => new Promise((r) => w.once(e, r));
const t = async (name, f) => { try { log(name, await f()); } catch (e) { log(name, "THROW", e.code, e.message.split("\n")[0]); } };

(async () => {
	log("main", isMainThread, threadId, parentPort, workerData);

	await t("echo", async () => {
		const w = new Worker(__filename, { workerData: { mode: "echo" }, argv: ["a1", "a2"], env: { FOO: "bar" } });
		const end = events(w);
		const online = once(w, "online");
		const tid = w.threadId > 0;
		const r = [];
		w.on("message", (m) => r.push(m));
		await online;
		await new Promise((res) => w.once("message", res));
		w.postMessage({ x: [1, 2, { y: new Date(0) }] });
		await new Promise((res) => w.once("message", res));
		w.postMessage("close");
		const ev = await end;
		return [r, ev, tid, typeof w.postMessage];
	});
	await t("fs", async () => {
		const f = path.join(dir, "in.txt");
		fs.writeFileSync(f, "from main");
		const w = new Worker(__filename, { workerData: { mode: "fs", file: f, cwd: process.cwd() } });
		const end = events(w);
		const m = await once(w, "message");
		await end;
		return [m, fs.readFileSync(f + ".out", "utf8")];
	});
	await t("shared", async () => {
		const sab = new SharedArrayBuffer(8);
		const ia = new Int32Array(sab);
		const ws = [0, 1, 2].map(() => new Worker(__filename, { workerData: { mode: "shared", sab } }));
		await Promise.all(ws.map((w) => events(w)));
		return [ia[0], ia[1] > 0];
	});
	await t("transfer", async () => {
		const buf = new Uint8Array([9, 8, 7]).buffer;
		const w = new Worker(__filename, { workerData: { mode: "transfer" } });
		const end = events(w);
		w.postMessage(buf, [buf]);
		const m = await once(w, "message");
		await end;
		return [m, buf.byteLength];
	});
	await t("port", async () => {
		const { port1, port2 } = new MessageChannel();
		const w = new Worker(__filename, { workerData: { mode: "port", port: port2 }, transferList: [port2] });
		const end = events(w);
		port1.postMessage("hi");
		const m = await new Promise((r) => port1.once("message", r));
		port1.close();
		await end;
		return m;
	});
	await t("throw", async () => events(new Worker(__filename, { workerData: { mode: "throw" } })));
	await t("reject", async () => events(new Worker(__filename, { workerData: { mode: "reject" } })));
	await t("exit", async () => {
		const w = new Worker(__filename, { workerData: { mode: "exit" } });
		const m = [];
		w.on("message", (x) => m.push(x));
		return [m, await events(w)];
	});
	await t("exitcode", async () => events(new Worker(__filename, { workerData: { mode: "exitcode" } })));
	await t("slow (main waits)", async () => {
		const f = path.join(dir, "slow.txt");
		const w = new Worker(__filename, { workerData: { mode: "slow", file: f } });
		await events(w);
		return fs.readFileSync(f, "utf8");
	});
	await t("stdout stream", async () => {
		const w = new Worker(__filename, { workerData: { mode: "stdio" }, stdout: true, stderr: true });
		const end = events(w);
		let o = "", e = "";
		w.stdout.on("data", (d) => (o += d));
		w.stderr.on("data", (d) => (e += d));
		await end;
		await new Promise((r) => setTimeout(r, 50));
		return [o, e];
	});
	await t("stdin stream", async () => {
		const w = new Worker(__filename, { workerData: { mode: "stdin" }, stdin: true, stdout: true });
		const end = events(w);
		let o = "";
		w.stdout.on("data", (d) => (o += d));
		w.stdin.write("line1\n");
		w.stdin.end("line2\n");
		await end;
		await new Promise((r) => setTimeout(r, 50));
		return JSON.stringify(o);
	});
	await t("nested", async () => {
		const w = new Worker(__filename, { workerData: { mode: "nested", depth: 1 } });
		const end = events(w);
		const m = await once(w, "message");
		await end;
		return [m.nested, m.depth, m.tid > 0];
	});
	await t("blocked parent", async () => {
		// the parent blocks in Atomics.wait while the worker does file system calls
		const f = path.join(dir, "blocked.txt");
		fs.writeFileSync(f, "hello");
		const sab = new SharedArrayBuffer(4);
		const ia = new Int32Array(sab);
		const w = new Worker(__filename, { workerData: { mode: "sync-fs-while-parent-blocked", file: f, sab } });
		const r = Atomics.wait(ia, 0, 0, 20000);
		await events(w);
		return [r, fs.readFileSync(f, "utf8")];
	});
	await t("blocked parent reads answers", async () => {
		// receiveMessageOnPort() without a turn in between: buffers that are transferred, and big ones
		const { port1, port2 } = new MessageChannel(), sab = new SharedArrayBuffer(8), ia = new Int32Array(sab), got = [];
		const w = new Worker(__filename, { workerData: { mode: "answers", port: port2, sab }, transferList: [port2] });
		const end = events(w);
		for (let i = 0; i < 3; i++) {
			Atomics.wait(ia, 0, i, 20000);
			const { message } = receiveMessageOnPort(port1) ?? {};
			got.push([message?.length, message?.[0]]);
			Atomics.store(ia, 1, i + 1);
			Atomics.notify(ia, 1);
		}
		port1.close();
		await end;
		return got;
	});
	await t("broadcast", async () => {
		const w = new Worker(__filename, { workerData: { mode: "broadcast" } });
		const end = events(w);
		await once(w, "message");
		const bc = new BroadcastChannel("nc-test");
		bc.postMessage("hello");
		const m = await once(w, "message");
		bc.close();
		await end;
		return m;
	});
	await t("require in worker", async () => {
		fs.writeFileSync(path.join(dir, "dep.js"), "module.exports = { dep: 'loaded', counter: (globalThis.__c = (globalThis.__c ?? 0) + 1) };");
		globalThis.__c = 10; // the worker has its own globals and module cache
		const w = new Worker(__filename, { workerData: { mode: "require", dir } });
		const end = events(w);
		const m = await once(w, "message");
		await end;
		return m;
	});
	await t("env", async () => {
		process.env.FOO = "from-parent";
		const w = new Worker(__filename, { workerData: { mode: "env" } });
		const end = events(w);
		const m = await once(w, "message");
		await end;
		return [m, process.env.WORKER_ONLY ?? null];
	});
	await t("terminate", async () => {
		const w = new Worker(__filename, { workerData: { mode: "loop" } });
		await once(w, "message");
		const p = events(w);
		const code = await w.terminate();
		return [code, (await p).map((x) => x[0])];
	});
	await t("eval", async () => {
		const w = new Worker("const { parentPort, workerData } = require('worker_threads'); parentPort.postMessage([workerData, typeof require, process.argv.slice(2)]);", { eval: true, workerData: 42, argv: ["z"] });
		const end = events(w);
		const m = await once(w, "message");
		await end;
		return m;
	});
	await t("eval fs", async () => {
		const w = new Worker(`require('worker_threads').parentPort.postMessage(require('fs').existsSync(${JSON.stringify(dir)}))`, { eval: true });
		const end = events(w);
		const m = await once(w, "message");
		await end;
		return m;
	});
	// The thread ends, not the process it shares with the host.
	await t("limit of memory", async () => {
		const w = new Worker("const all = []; (function more() { all.push(JSON.stringify(process.config).slice(0, 1000)); setImmediate(more); })();", { eval: true, resourceLimits: { maxOldGenerationSizeMb: 50 } });
		return (await once(w, "error")).code;
	});
	await t("bad path", () => new Worker("worker.js"));
	await t("receiveMessageOnPort", () => { const { port1, port2 } = new MessageChannel(); port1.postMessage(5); const r = receiveMessageOnPort(port2); port1.close(); return r; });
	await t("missing file", async () => events(new Worker(path.join(dir, "nope.js"))));
	fs.rmSync(dir, { recursive: true });
})();
