// The inspector, as the host allows it (NODECOMPAT_INSPECTOR=1 in its environment) or not. Says ok or FAIL, not diffed.
"use strict";
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs"), net = require("node:net"), os = require("node:os"), path = require("node:path");
const { PassThrough } = require("node:stream");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "inspector-"));
const allowed = process.features.inspector;
const say = (what, ok, more = "") => (ok || (process.exitCode = 1), console.log(ok ? "ok  " : "FAIL", what, ok ? "" : more));
const file = (name, text) => (fs.writeFileSync(path.join(dir, name), text), path.join(dir, name));
const node = (args, env = {}) => {
	const r = spawnSync(process.execPath, args, { cwd: dir, encoding: "utf8", env: { ...process.env, ...env }, timeout: 20000 });
	return { ...r, all: `${r.status} ${r.signal} ${r.stdout}${r.stderr}` };
};
const code = (fn) => { try { fn(); } catch (e) { return e.code; } };
const taken = (sub) => (fs.existsSync(path.join(dir, sub)) ? fs.readdirSync(path.join(dir, sub)) : []).map((f) => JSON.parse(fs.readFileSync(path.join(dir, sub, f), "utf8")));

const work = file("work.js", "function busy() { let n = 0; for (let i = 0; i < 3e6; i++) n += i % 7; return n; }\nglobalThis.kept = Array.from({ length: 5e4 }, () => ({ a: [] })); busy();");

function profiles() {
	node(["--cpu-prof", "--cpu-prof-dir=cpu", work]);
	say("--cpu-prof", taken("cpu").length === 1 && taken("cpu")[0].nodes.some((n) => n.callFrame.functionName === "busy"));
	node(["--heap-prof", "--heap-prof-dir=heap", work]);
	say("--heap-prof", taken("heap").length === 1 && !!taken("heap")[0].head);
	node([work], { NODE_V8_COVERAGE: "cov" });
	const urls = taken("cov").flatMap((c) => c.result.map((s) => s.url));
	say("NODE_V8_COVERAGE", urls.some((u) => u.endsWith("/work.js")) && !urls.some((u) => u.includes("nodecompat/")), urls.join(" "));
	node(["-e", "const v8 = require('v8'); v8.takeCoverage(); v8.takeCoverage(); v8.stopCoverage()"], { NODE_V8_COVERAGE: "take" });
	say("v8.takeCoverage(), stopCoverage()", taken("take").length === 2, taken("take").length);
	const t = node(["--test", "--experimental-test-coverage", file("a.test.js", "require('node:test')('x', () => require('./work.js'));")]);
	say("coverage of node --test", /work\.js +\| +100/.test(t.stdout), t.all);
}

function preview() {
	return new Promise((resolve) => {
		const input = new PassThrough(), output = Object.assign(new PassThrough(), { columns: 80 });
		let text = "";
		output.on("data", (d) => (text += d));
		const r = require("node:repl").start({ input, output, terminal: true, preview: true, useColors: false, prompt: "> " });
		input.write("[20 + 22, 'x']");
		setTimeout(() => {
			say("the REPL's preview", text.includes("[ 42, 'x' ]"), JSON.stringify(text));
			r.close();
			resolve();
		}, 500);
	});
}

function refused() {
	const inspector = require("node:inspector");
	say("inspector is refused", ["Session", "open", "waitForDebugger"].every((k) => code(() => new inspector[k]()) === "ERR_INSPECTOR_NOT_AVAILABLE") && inspector.url() === undefined);
	say("inspector/promises is refused", code(() => new (require("node:inspector/promises").Session)()) === "ERR_INSPECTOR_NOT_AVAILABLE");
	say("process.binding() of it is refused", !!code(() => process.binding("inspector")));
	for (const args of [["--inspect"], ["--inspect-brk=0"], ["--inspect-wait"], ["inspect"], ["--cpu-prof"], ["--heap-prof"]]) {
		const r = node([...args, work]);
		say(`node ${args} is refused`, r.status === 9 && /not available/.test(r.stderr), r.all);
	}
	const c = node([work], { NODE_V8_COVERAGE: "cov" });
	say("no coverage, and a warning", c.status === 0 && /coverage could not be collected/.test(c.stderr) && !taken("cov").length, c.all);
	const t = node(["--test", "--experimental-test-coverage", file("b.test.js", "require('node:test')('x', () => {});")]);
	say("node --test says it has no coverage", /# pass 1|pass 1/.test(t.stdout) && /coverage could not be collected/.test(t.stderr), t.all);
	say("v8.takeCoverage() does nothing", code(() => require("node:v8").takeCoverage()) === undefined);
	const r = node([work], { NODE_OPTIONS: "--inspect", NODECOMPAT_INSPECTOR: "1" });
	say("also in NODE_OPTIONS, whatever the guest's environment says", r.status === 9, r.all);
	const i = node(["--expose-internals", "-e", `
		const { internalBinding } = require("internal/test/binding");
		let got = "none";
		require("internal/util/inspector").sendInspectorCommand((s) => (got = s), () => {});
		let b = "refused"; try { b = typeof internalBinding("inspector").Connection; } catch {}
		console.log(got, b, internalBinding("config").hasInspector)`]);
	say("--expose-internals gives no session", i.stdout === "none refused false\n", i.all);
}

/** A debugger's end of the WebSocket: what paused the program, one after the other. */
function attach(url, onPaused, onClose) {
	const { hostname, port, pathname } = new URL(url), s = net.connect(port, hostname);
	let id = 0, data = Buffer.alloc(0), open = false;
	const send = (method, params) => {
		const text = Buffer.from(JSON.stringify({ id: ++id, method, params })), head = Buffer.from([0x81, 0xfe, 0, 0, 0, 0, 0, 0]);
		head.writeUInt16BE(text.length, 2);
		s.write(Buffer.concat([head, text])); // the mask is 0
	};
	s.write(`GET ${pathname} HTTP/1.1\r\nHost: ${hostname}:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${"A".repeat(22)}==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
	s.on("data", (d) => {
		data = Buffer.concat([data, d]);
		if (!open) {
			const end = data.indexOf("\r\n\r\n");
			if (end < 0) return;
			open = true;
			data = data.subarray(end + 4);
			for (const m of ["Runtime.enable", "Debugger.enable", "Runtime.runIfWaitingForDebugger"]) send(m);
		}
		while (data.length >= 2) {
			let n = data[1] & 127, at = 2;
			if (n === 126) (n = data.length >= 4 ? data.readUInt16BE(2) : Infinity), (at = 4);
			else if (n === 127) (n = data.length >= 10 ? Number(data.readBigUInt64BE(2)) : Infinity), (at = 10);
			if (data.length < at + n) break;
			const text = data.subarray(at, at + n).toString(), opcode = data[0] & 15;
			data = data.subarray(at + n);
			if (opcode === 1 && JSON.parse(text).method === "Debugger.paused") onPaused(JSON.parse(text).params, send);
		}
	});
	s.on("error", () => {});
	s.on("close", onClose);
}

/** `attached`: stopped at a statement in a debugger; else it still waits for one. */
function paused(signal, attached) {
	return new Promise((resolve) => {
		const p = spawn(process.execPath, ["--inspect-brk=127.0.0.1:0", file("stop.js", "let secret = 1;\ndebugger;\nconsole.log('went on');")], { stdio: ["ignore", "pipe", "pipe"] });
		let err = "", out = "", url, stops = 0, closed = false, exit;
		const late = setTimeout(() => { say(`a program ${attached ? "paused in" : "waiting for"} the debugger ends by ${signal}`, false, `stops ${stops} closed ${closed} exit ${exit} ${err}`); p.kill("SIGKILL"); resolve(); }, 15000);
		const done = () => {
			if (!closed || !exit) return;
			clearTimeout(late);
			say(`a program ${attached ? "paused in" : "waiting for"} the debugger ends by ${signal}`, exit === signal && stops === (attached ? 2 : 0) && out === "", `${exit} ${stops} ${out}`);
			const again = net.connect(new URL(url).port, "127.0.0.1");
			again.on("connect", () => { say("and its port with it", false); again.destroy(); resolve(); });
			again.on("error", (e) => { say("and its port with it", e.code === "ECONNREFUSED", e.code); resolve(); });
		};
		p.stdout.on("data", (d) => (out += d));
		p.stderr.on("data", (d) => {
			err += d;
			if (url || !(url = /ws:\S+/.exec(err)?.[0])) return;
			if (!attached) return setTimeout(() => { closed = true; p.kill(signal); }, 300);
			attach(url, (_why, send) => (++stops === 1 ? send("Debugger.resume") : p.kill(signal)), () => { closed = true; done(); });
		});
		p.on("exit", (_code, s) => { exit = s; done(); });
	});
}

/** Messages to the host that make no sense may end this program, not the host: the next one runs. */
function nonsense() {
	const { all } = node(["-e", `
		const { MessagePort } = require("worker_threads"), http = require("http");
		const { postMessage } = MessagePort.prototype, ports = new Set();
		MessagePort.prototype.postMessage = function (...a) { ports.add(this); return postMessage.apply(this, a); };
		const open = (port, more) => ({ t: "inspect", op: "open", host: "127.0.0.1", port, title: "", file: "", publish: ["stderr", "http"], ...more });
		require("fs").readFile("/etc/hosts", () => {
			const all = [{ t: "inspect" }, { t: "inspect", op: "open" }, { t: "inspect", op: "connect", id: 1 }, { t: "inspect", op: "dispatch", id: 1, message: 1n }, { t: "inspect", op: "dispatch", id: 1, message: "{" },
				{ t: "inspect", op: "connect", id: {} }, { t: "inspect", op: "disconnect", id: 1n }, { t: "inspect", op: "close" }, open(1n), open(0, { sab: 1n, publish: [1n, null] }), { t: "inspect", op: "close" },
				open(9333, { title: 1n, file: {}, sab: new SharedArrayBuffer(8) })];
			for (const p of ports) for (const m of all) try { postMessage.call(p, m); } catch {}
		});
		setTimeout(() => http.get({ port: 9333, path: "/json/list" }, (r) => r.on("end", () => process.exit()).resume()).on("error", () => process.exit()), 300);`]);
	say("messages to the host that make no sense do not end it", all.includes("listening on ws://127.0.0.1:9333/") && node(["-p", "1"]).stdout === "1\n", all);
}

/** Sessions that open and close, some at once, while other threads end. */
function brief() {
	const thread = `const s = new (require("inspector").Session)(); s.connectToMainThread(); const ms = require("worker_threads").workerData;
		const end = () => { s.disconnect(); console.log("closed"); };
		if (ms) s.post("Runtime.enable", () => setTimeout(end, ms)); else end();`;
	const r = node(["-e", `
		const { Worker } = require("worker_threads");
		let n = 0;
		const next = () => { if (n < 120) new Worker(${JSON.stringify(thread)}, { eval: true, workerData: n++ % 4 * 5 }).on("exit", next); };
		for (let i = 0; i < 4; i++) next();`]);
	say("brief sessions with the main thread while other threads end", r.status === 0 && r.stdout === "closed\n".repeat(120), r.all.slice(-300));
}

(async () => {
	console.log(`# the inspector is ${allowed ? "allowed" : "refused"}`);
	if (!allowed) refused();
	else {
		profiles();
		await preview();
		nonsense();
		brief();
	}
	if (allowed) for (const signal of ["SIGTERM", "SIGKILL"]) for (const attached of [true, false]) await paused(signal, attached);
	fs.rmSync(dir, { recursive: true });
})();
