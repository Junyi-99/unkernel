// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Junyi-99
// Streams through child processes: big stdin to stdout (backpressure both ways), pipe(), inherit, EPIPE, many children.
const cp = require("child_process");
const log = (...a) => console.log(...a);
const steps = [];
const step = (n, f) => steps.push([n, f]);

step("8 MB through cat", (done) => {
	const c = cp.spawn("cat");
	let n = 0;
	c.stdout.on("data", (d) => (n += d.length));
	c.on("close", (code) => { log("cat", code, n); done(); });
	const chunk = Buffer.alloc(100000, 1);
	let sent = 0;
	(function w() {
		while (sent < 8e6) {
			sent += chunk.length;
			if (!c.stdin.write(chunk)) return c.stdin.once("drain", w);
		}
		c.stdin.end();
	})();
});
step("pipe chain", (done) => {
	const a = cp.spawn("sh", ["-c", "seq 1 20000"]);
	const b = cp.spawn("wc", ["-l"]);
	a.stdout.pipe(b.stdin);
	let o = "";
	b.stdout.on("data", (d) => (o += d));
	b.on("close", () => { log("wc", o.trim()); done(); });
});
step("inherit", (done) => {
	const c = cp.spawn("sh", ["-c", "echo inherited-out"], { stdio: ["ignore", "inherit", "inherit"] });
	c.on("close", (code) => { log("inherit close", code); done(); });
});
step("EPIPE on stdin", (done) => {
	const c = cp.spawn("sh", ["-c", "exit 0"]);
	c.stdin.on("error", (e) => log("stdin error", e.code));
	c.on("close", (code) => { log("closed", code); done(); });
	setTimeout(() => c.stdin.write("data after exit"), 200);
	setTimeout(() => done(), 600);
});
step("50 children at once", (done) => {
	let n = 0, sum = 0;
	for (let i = 0; i < 50; i++) {
		const c = cp.spawn("sh", ["-c", `echo ${i}`]);
		c.stdout.on("data", (d) => (sum += +d));
		c.on("close", () => { if (++n === 50) { log("50 children", sum); done(); } });
	}
});
step("exit code range", (done) => {
	log(cp.spawnSync("sh", ["-c", "exit 255"]).status, cp.spawnSync("sh", ["-c", "exit 256"]).status);
	done();
});
step("stdout flood with maxBuffer", (done) => {
	cp.exec("seq 1 200000", { maxBuffer: 1000 }, (err, so) => { log("maxBuffer", err && err.code, so.length <= 1000); done(); });
});
step("spawnSync big", (done) => {
	const r = cp.spawnSync("sh", ["-c", "seq 1 300000"], { maxBuffer: 100 * 1024 * 1024 });
	log("spawnSync big", r.stdout.length, r.status);
	const r2 = cp.spawnSync("cat", { input: Buffer.alloc(3e6, 65), maxBuffer: 1e8 });
	log("spawnSync input 3MB", r2.stdout.length);
	done();
});
step("env", (done) => {
	const r = cp.spawnSync("sh", ["-c", "echo $A $B"], { env: { A: "1", B: 2, PATH: process.env.PATH }, encoding: "utf8" });
	log("env", JSON.stringify(r.stdout));
	done();
});
step("uid", (done) => {
	log(cp.execSync("id -u", { encoding: "utf8" }).trim() === String(process.getuid()));
	done();
});
(async () => {
	for (const [n, f] of steps) { log("--", n); await new Promise((r) => f(r)); }
	log("done");
})();
