// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Junyi-99
// child_process against the guest: spawn, pipes, exit codes, signals, errors, sync calls, exec.
const cp = require("child_process");
const log = (...a) => console.log(...a);
const t = [];
const step = (name, fn) => t.push([name, fn]);

step("spawn echo", (done) => {
	const c = cp.spawn("sh", ["-c", "echo out; echo err >&2; exit 3"]);
	let o = "", e = "";
	c.stdout.on("data", (d) => (o += d));
	c.stderr.on("data", (d) => (e += d));
	c.on("exit", (code, sig) => log("exit", code, sig));
	c.on("close", (code, sig) => { log("close", code, sig, JSON.stringify(o), JSON.stringify(e), typeof c.pid); done(); });
});
step("stdin pipe", (done) => {
	const c = cp.spawn("cat");
	let o = "";
	c.stdout.setEncoding("utf8").on("data", (d) => (o += d));
	c.on("close", (code) => { log("cat", code, JSON.stringify(o)); done(); });
	c.stdin.write("hello ");
	c.stdin.end("world\n");
});
step("big pipe", (done) => {
	const c = cp.spawn("sh", ["-c", "head -c 3000000 /dev/zero | tr '\\0' x"]);
	let n = 0;
	c.stdout.on("data", (d) => (n += d.length));
	c.on("close", (code) => { log("big", code, n); done(); });
});
step("ENOENT", (done) => {
	const c = cp.spawn("definitely-not-here", ["a", "b"]);
	c.on("error", (e) => log("error", e.message, e.code, e.errno, e.syscall, e.path, JSON.stringify(e.spawnargs)));
	c.on("close", (code) => { log("close", code, c.pid); done(); });
});
step("kill", (done) => {
	const c = cp.spawn("sleep", ["30"]);
	c.on("spawn", () => log("spawned", c.pid > 0));
	c.on("exit", (code, sig) => log("killed", code, sig, c.killed));
	c.on("close", () => done());
	setTimeout(() => log("kill ->", c.kill()), 50);
});
step("kill SIGKILL by name", (done) => {
	const c = cp.spawn("sleep", ["30"]);
	c.on("exit", (code, sig) => { log("sigkill", code, sig); done(); });
	setTimeout(() => c.kill("SIGKILL"), 50);
});
step("process.kill", (done) => {
	const c = cp.spawn("sleep", ["30"]);
	c.on("exit", (code, sig) => { log("process.kill", code, sig); done(); });
	c.on("spawn", () => { log("alive", process.kill(c.pid, 0)); process.kill(c.pid, "SIGTERM"); });
});
step("process.kill ESRCH", (done) => {
	try { process.kill(99999, 0); } catch (e) { log("esrch", e.code, e.syscall, e.message); }
	done();
});
step("cwd env", (done) => {
	const c = cp.spawn("sh", ["-c", "pwd; echo $FOO; echo $0"], { cwd: "/tmp", env: { FOO: "bar", PATH: process.env.PATH } });
	let o = "";
	c.stdout.on("data", (d) => (o += d));
	c.on("close", () => { log("cwdenv", JSON.stringify(o)); done(); });
});
step("shell true", (done) => {
	const c = cp.spawn("echo $((1+2)) && echo hi", { shell: true });
	let o = "";
	c.stdout.on("data", (d) => (o += d));
	c.on("close", (code) => { log("shell", code, JSON.stringify(o)); done(); });
});
step("stdio ignore/inherit", (done) => {
	const c = cp.spawn("sh", ["-c", "echo ignored"], { stdio: "ignore" });
	log("ignore streams", c.stdout, c.stdin);
	c.on("close", (code) => { log("ignore close", code); done(); });
});
step("exec", (done) => {
	cp.exec("echo a; echo b >&2; exit 2", (err, so, se) => { log("exec", err && err.code, err && err.killed, err && err.signal, JSON.stringify(so), JSON.stringify(se), err && err.message); done(); });
});
step("exec ok", (done) => {
	cp.exec("echo fine", (err, so, se) => { log("exec ok", err, JSON.stringify(so), JSON.stringify(se)); done(); });
});
step("execFile", (done) => {
	cp.execFile("sh", ["-c", "echo $1", "x", "arg1"], (err, so) => { log("execFile", err, JSON.stringify(so)); done(); });
});
step("promisified exec", async (done) => {
	const util = require("util");
	const r = await util.promisify(cp.exec)("echo prom");
	log("promisify", JSON.stringify(r));
	try { await util.promisify(cp.exec)("exit 4"); } catch (e) { log("promisify fail", e.code, JSON.stringify(e.stdout), JSON.stringify(e.stderr)); }
	done();
});
step("exec timeout", (done) => {
	cp.exec("sleep 30", { timeout: 100 }, (err) => { log("timeout", err && err.killed, err && err.signal); done(); });
});
step("spawnSync", (done) => {
	const r = cp.spawnSync("sh", ["-c", "echo so; echo se >&2; exit 5"]);
	log("spawnSync", r.status, r.signal, JSON.stringify(String(r.stdout)), JSON.stringify(String(r.stderr)), r.output.length, typeof r.pid, r.error);
	const r2 = cp.spawnSync("cat", { input: "from input", encoding: "utf8" });
	log("input", r2.status, JSON.stringify(r2.stdout));
	const r3 = cp.spawnSync("nope-nope");
	log("enoent", r3.error && r3.error.message, r3.error && r3.error.code, r3.status, r3.pid, r3.stdout);
	const r4 = cp.spawnSync("sleep", ["30"], { timeout: 100 });
	log("sync timeout", r4.error && r4.error.code, r4.signal, r4.status);
	const r5 = cp.spawnSync("sh", ["-c", "kill -9 $$"]);
	log("sync signal", r5.status, r5.signal);
	done();
});
step("execSync", (done) => {
	log("execSync", JSON.stringify(cp.execSync("echo x; echo y").toString()));
	log("execSync enc", JSON.stringify(cp.execSync("echo enc", { encoding: "utf8" })));
	try { cp.execSync("echo bad >&2; exit 9", { stdio: "pipe" }); } catch (e) { log("execSync fail", e.status, e.signal, JSON.stringify(e.stderr.toString()), JSON.stringify(e.message)); }
	log("execFileSync", JSON.stringify(cp.execFileSync("echo", ["a", "b"], { encoding: "utf8" })));
	log("pwd", cp.execSync("pwd", { cwd: "/usr", encoding: "utf8" }).trim());
	done();
});
step("fork", (done) => {
	const c = cp.fork(__dirname + "/cp-child.js", ["arg"], { silent: true });
	let o = "";
	c.stdout.on("data", (d) => (o += d));
	c.on("message", (m) => {
		log("parent got", JSON.stringify(m));
		if (m.hello) c.send({ reply: "pong", n: m.n + 1 });
	});
	c.on("exit", (code) => log("fork exit", code));
	c.on("close", () => { log("fork out", JSON.stringify(o)); done(); });
});
step("detached unref", (done) => {
	const c = cp.spawn("sh", ["-c", "sleep 0.2"], { detached: true, stdio: "ignore" });
	c.unref();
	log("unref ok", typeof c.pid);
	done();
});

(async () => {
	for (const [name, fn] of t) {
		log("--", name);
		await new Promise((r) => fn(r));
	}
	log("done");
})();
