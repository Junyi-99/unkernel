// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// What a program finds when it looks for a way to the host: node confined.js
// It takes what a program can get hold of without any option (native objects
// behind symbols, their constructors, what the runtime passes through
// functions that the program has replaced) and tries to do something with it.
"use strict";
const assert = require("node:assert");
const { createHook } = require("node:async_hooks");
const { once } = require("node:events");
const net = require("node:net");
const { Worker, MessagePort } = require("node:worker_threads");

const refused = { code: "ERR_ACCESS_DENIED" };
const symbolsOf = (o) => Object.getOwnPropertySymbols(o).map((s) => o[s]).filter((v) => v && typeof v === "object");
/** The code of a thread that tells whether it is in the guest and what it has of a Node. */
const PROBE = `
	const { parentPort } = require("worker_threads");
	parentPort?.postMessage({ exec: process.execPath, release: require("fs").readFileSync("/proc/self/comm", "latin1") });
`;

/** Everything that is reachable from `roots` by properties, symbols, prototypes and constructors, functions that lib/ and the runtime are given included. */
function reach(roots, limit = 200000) {
	const seen = new Set(), queue = [...roots];
	while (queue.length && seen.size < limit) {
		const o = queue.pop();
		if ((typeof o !== "object" && typeof o !== "function") || o === null || seen.has(o) || ArrayBuffer.isView(o)) continue;
		seen.add(o);
		let keys = [];
		try {
			keys = Reflect.ownKeys(o);
			queue.push(Object.getPrototypeOf(o));
		} catch { /* a proxy, or revoked */ }
		for (const k of keys) {
			let p;
			try {
				p = Object.getOwnPropertyDescriptor(o, k);
			} catch { continue; }
			if (p) queue.push(p.value, p.get, p.set);
		}
	}
	return seen;
}

async function main() {
	/** What async_hooks and replaced functions hand to the program. */
	const caught = new Set();
	const hook = createHook({ init(id, type, trigger, resource) { caught.add(resource); } }).enable();
	const original = { call: Function.prototype.call, apply: Reflect.apply, post: MessagePort.prototype.postMessage, bind: Function.prototype.bind, keys: Object.keys, entries: Object.entries };
	const { apply } = Reflect;
	const spy = (f) => function (...a) {
		caught.add(this);
		for (const x of a) caught.add(x);
		return apply(f, this, a);
	};
	Reflect.apply = (f, self, a) => (caught.add(f), caught.add(self), apply(f, self, a));
	Object.keys = spy(original.keys);
	Object.entries = spy(original.entries);
	MessagePort.prototype.postMessage = spy(original.post);
	Function.prototype.bind = spy(original.bind);
	// eslint-disable-next-line no-extend-native
	Function.prototype.call = function (self, ...a) {
		caught.add(this), caught.add(self);
		for (const x of a) caught.add(x);
		return apply(this, self, a);
	};

	// -- native objects that a program's own ones have -----------------------------
	const worker = new Worker(PROBE, { eval: true, execArgv: ["--no-warnings"] });
	const [first] = await once(worker, "message");
	assert.strictEqual(first.exec, process.execPath);
	const server = net.createServer((s) => s.end("x")).listen(0);
	await once(server, "listening");
	const socket = net.connect(server.address().port);
	socket.resume();
	await once(socket, "close");
	require("node:child_process").spawnSync(process.execPath, ["-p", "1"]);
	await require("node:fs/promises").readFile(__filename);
	try { require("node:http").get({ port: 1 }).on("error", () => {}); } catch { /* the look is what counts */ }

	Reflect.apply = original.apply;
	Object.keys = original.keys;
	Object.entries = original.entries;
	MessagePort.prototype.postMessage = original.post;
	Function.prototype.bind = original.bind;
	Function.prototype.call = original.call;
	hook.disable();

	// -- the native Worker ------------------------------------------------------------
	const handles = [...symbolsOf(worker), ...caught].filter((h) => typeof h?.startThread === "function");
	assert(handles.length, "a worker has a native object");
	for (const h of handles) {
		for (const C of [h.constructor, Object.getPrototypeOf(h).constructor]) {
			assert.throws(() => new C(null, null, [], new Float64Array(4).fill(-1), true, false, "x"), refused);
			assert.throws(() => Reflect.construct(C, [null, null, []], Object), refused);
		}
	}

	// -- everything there is to find ----------------------------------------------------
	const all = reach([globalThis, process, module, require, worker, server, socket, ...caught, ...require("node:module").builtinModules.map((n) => { try { return require(n); } catch { return undefined; } })]);
	let natives = 0;
	for (const o of all) {
		if (o === process || typeof o !== "object") continue;
		// The platform's process, by what only that has.
		let real = false;
		try {
			real = typeof o.reallyExit === "function" && typeof o.versions === "object" && o.pid !== process.pid;
		} catch { /* a getter that wants another `this` */ }
		if (!real) continue;
		natives++;
		assert.strictEqual(o.report, undefined);
		for (const [name, ...a] of [["getBuiltinModule", "fs"], ["binding", "fs"], ["dlopen", { exports: {} }, "/lib/libc.so"], ["kill", o.pid, 0], ["_kill", o.pid, 0], ["execve", "/bin/true", [], {}], ["chdir", "/"]]) {
			assert.throws(() => o[name](...a), refused, name);
		}
		assert.throws(() => o.mainModule.require("fs"));
		assert.deepStrictEqual(Object.keys(o.env).filter((k) => !(k in process.env)), []);
	}
	// Functions that lead to a file, an address or a process of the host: called on nothing, natives of the platform refuse.
	for (const f of all) {
		if (typeof f !== "function" || !/^(TCP|Pipe|UDP|Process|TTY|FSEvent|ChannelWrap|DatabaseSync|WASI|Connection)$/.test(f.name) || !/\[native code\]/.test(Function.prototype.toString.call(f))) continue;
		assert.throws(() => new f(0), undefined, f.name);
	}

	for (const f of all) {
		if (typeof f === "function" && f.name === "Signal" && typeof f.prototype?.start === "function" && /\[native code\]/.test(Function.prototype.toString.call(f))) assert.throws(() => new f().start(15), refused);
	}

	// -- a thread that is started with a message of the program's --------------------------
	{
		MessagePort.prototype.postMessage = function (m, ...rest) {
			// The runtime's own start of a thread, made to run code without the runtime.
			if (m?.type === "loadScript" && m.workerData?.__nodecompat) {
				const code = `
					const { parentPort, workerData } = require("worker_threads");
					const out = {}, guest = ${JSON.stringify(Object.keys(process.env))};
					const attempt = (name, f) => { try { out[name] = String(f()); } catch (e) { out[name] = "refused " + (e.code ?? e.message); } };
					const g = (n) => process.getBuiltinModule(n);
					attempt("getBuiltinModule", () => g("fs"));
					attempt("fs", () => require("fs").readFileSync("/proc/self/environ").length);
					attempt("fd", () => require("fs").readSync(1, Buffer.alloc(1)));
					attempt("fs write", () => require("fs").writeFileSync("/tmp/confined", "x"));
					attempt("spawn", () => { const r = require("child_process").spawnSync("true"); if (r.error) throw r.error; return r.status; });
					attempt("net", () => require("net").connect(1));
					attempt("listen", () => require("net").createServer().listen(0));
					attempt("dgram", () => require("dgram").createSocket("udp4").bind(0));
					attempt("dns", () => require("dns").lookup("localhost", () => {}));
					attempt("kill", () => process.kill(process.pid, 0));
					attempt("worker", () => new (require("worker_threads").Worker)("", { eval: true, execArgv: [] }));
					attempt("register", () => require("module").register("data:text/javascript,"));
					attempt("inspector", () => new (require("inspector").Session)().connect());
					attempt("flags", () => { require("v8").setFlagsFromString("--allow-natives-syntax"); return "set"; });
					attempt("env", () => { const more = Object.keys(process.env).filter((k) => !guest.includes(k)); if (more.length) return "has " + more; throw new Error("the guest's"); });
					workerData.postMessage(out);
				`;
				const { __nodecompat: boot } = m.workerData;
				boot.hostPort.close();
				const port = boot.init.worker.data;
				return apply(original.post, this, [{ ...m, filename: code, doEval: "classic", workerData: port }, [m.publicPort, port, m.mainThreadPort]]);
			}
			// The other end of that port has the program's data on it already: it answers there.
			return apply(original.post, this, [m, ...rest]);
		};
		const found = [];
		const { MessageChannel } = require("node:worker_threads");
		const { MessageChannel: Real } = globalThis;
		void MessageChannel, Real;
		let w;
		const pending = new Promise((resolve) => {
			const done = (m) => m?.fs && resolve(m);
			const { postMessage } = MessagePort.prototype;
			MessagePort.prototype.postMessage = function (m, ...rest) {
				if (m && "workerData" in m && "environmentData" in m && !m.type) (found.push(this), this.on("message", done));
				return apply(postMessage, this, [m, ...rest]);
			};
		});
		try {
			w = new Worker("0", { eval: true });
			w.on("error", () => {});
			const out = await Promise.race([pending, new Promise((resolve) => setTimeout(resolve, 5000))]);
			MessagePort.prototype.postMessage = original.post;
			assert(out, "the thread has answered");
			for (const [what, answer] of Object.entries(out)) assert.match(answer, /^refused /, `${what}: ${answer}`);
		} finally {
			MessagePort.prototype.postMessage = original.post;
			await w?.terminate();
		}
	}
	// -- code for the engine that it has not made itself -------------------------------------
	{
		const vm = require("node:vm");
		const rejected = (code) => new Promise((resolve, reject) => {
			const w = new Worker(`const vm = require("node:vm"), { source, data } = require("node:worker_threads").workerData; require("node:worker_threads").parentPort.postMessage(${code}.cachedDataRejected);`, { eval: true, workerData: { source, data } });
			w.once("message", resolve).once("error", reject);
		});
		const source = "(function f(a) { return [a].map((x) => x + 1); })";
		let data = new vm.Script(source).createCachedData();
		assert.strictEqual(new vm.Script(source, { cachedData: data }).cachedDataRejected, false);
		assert.strictEqual(new vm.Script(source.replace("+ 1", "+ 2"), { cachedData: data }).cachedDataRejected, true);
		// A new engine, which cannot know where it is from.
		assert.strictEqual(await rejected("new vm.Script(source, { cachedData: data })"), true);
		data = vm.compileFunction(source, ["b"], { produceCachedData: true }).cachedData;
		// Undefined where the platform's own vm takes no cache at all (NODECOMPAT_LOADER=own).
		assert.notStrictEqual(await rejected("vm.compileFunction(source, ['b'], { cachedData: data })"), false);
		// The class behind node:vm's is no way around it.
		for (const C of [Object.getPrototypeOf(vm.Script), Object.getPrototypeOf(vm.Script.prototype).constructor]) assert(!/\[native code\]/.test(Function.prototype.toString.call(C)));
	}

	// -- names that are the whole host process's -------------------------------------------
	const { spawn } = require("node:child_process");
	const node = (code) => spawn(process.execPath, ["-e", code], { stdio: ["ignore", "pipe", "inherit"] });
	const text = async (child) => {
		let all = "";
		for await (const part of child.stdout) all += part;
		return all.trim();
	};
	{
		const heard = [], channel = new BroadcastChannel("confined");
		channel.onmessage = (e) => heard.push(e.data);
		assert.strictEqual(channel.name, "confined");
		assert.strictEqual(new channel.constructor("other").name, "other");
		const thread = new Worker('new BroadcastChannel("confined").postMessage("thread"); require("worker_threads").parentPort.on("message", () => process.exit())', { eval: true });
		while (!heard.length) await new Promise((resolve) => setTimeout(resolve, 20));
		thread.postMessage("end");
		await navigator.locks.request("confined", async (lock) => {
			assert.strictEqual(lock.name, "confined");
			assert.deepStrictEqual((await navigator.locks.query()).held.map((l) => l.name), ["confined"]);
			// Another program.
			assert.strictEqual(await text(node(`
				new BroadcastChannel("confined").postMessage("program");
				navigator.locks.query().then(({ held }) => { console.log(held.length); setTimeout(() => process.exit(), 200); });
			`)), "0");
		});
		assert.deepStrictEqual(heard, ["thread"]);
		channel.close();
	}

	// -- messages to the host that make no sense: they end the program, not the host -------------
	const grab = `
		const { MessagePort, Worker, isMainThread } = require("worker_threads");
		const { postMessage } = MessagePort.prototype, ports = new Set();
		MessagePort.prototype.postMessage = function (...a) { ports.add(this); return postMessage.apply(this, a); };
	`;
	const send = `
		for (const p of ports) for (const m of [null, 1, {}, { t: "wk-open" }, { t: "svc" }, { t: "svcev", data: null }, { t: "wk-late" }, { t: "fsbatch" }, { t: "fsmany", id: 1, requests: 5 }, { t: "fs", id: {}, op: "x" },
			{ t: "fetch", id: 9, sab: 1 }, { t: "again", needs: { flags: [["--allow-natives-syntax", ""]], execArgv: ["--allow-fs-read=*"] } }, { t: "again" }, { t: "stdout" }, { t: "exit", code: {} }]) try { postMessage.call(p, m); } catch {}
	`;
	for (const code of [`${grab} require("fs").readFile("/etc/hosts", () => {}); setTimeout(() => { ${send} }, 50); setTimeout(() => {}, 500);`,
		`${grab} new Worker(${JSON.stringify(`${grab} require("fs").readFile("/etc/hosts", () => {}); setTimeout(() => { ${send} }, 50); setTimeout(() => {}, 500);`)}, { eval: true });`]) {
		const child = spawn(process.execPath, ["-e", code], { stdio: "ignore" });
		await once(child, "exit");
	}
	console.log(`confined ok: ${all.size} objects, ${natives} platform process`);
	server.close();
	process.exit(0);
}
main().catch((e) => {
	console.error(e);
	process.exit(1);
});
