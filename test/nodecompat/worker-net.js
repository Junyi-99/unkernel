// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Processes and sockets of worker threads: several use them at once, and one
// that is terminated leaves nothing open. The program is the worker too.
"use strict";
const cp = require("child_process");
const net = require("net");
const { once } = require("events");
const { Worker, isMainThread, parentPort, workerData } = require("worker_threads");

const start = (what) => new Worker(__filename, { workerData: what });
/** What a server on `port` says; undefined: nobody listens. */
const ask = (port) => new Promise((yes) => {
	let text = "";
	net.connect(port, "127.0.0.1").on("data", (d) => (text += d)).on("error", () => yes(undefined)).on("end", () => yes(text));
});

if (!isMainThread) {
	if (workerData.serve !== undefined) {
		const s = net.createServer((c) => c.end(`server ${workerData.serve}`));
		s.listen(0, "127.0.0.1", () => parentPort.postMessage(s.address().port));
	} else {
		const { n } = workerData;
		const sync = cp.execFileSync("echo", [`sync ${n}`], { encoding: "utf8" }).trim();
		const child = cp.spawn("cat");
		let text = "";
		child.stdout.on("data", (d) => (text += d));
		child.on("close", (code) => parentPort.postMessage([sync, text, code]));
		child.stdin.end(`through cat ${n}`);
	}
} else (async () => {
	const children = [1, 2, 3].map((n) => start({ n }));
	for (const [m] of await Promise.all(children.map((w) => once(w, "message")))) console.log("child", JSON.stringify(m));

	const servers = [1, 2].map((serve) => start({ serve }));
	const ports = (await Promise.all(servers.map((w) => once(w, "message")))).map(([p]) => p);
	console.log("servers", await Promise.all(ports.map(ask)));
	await servers[0].terminate();
	console.log("one terminated", await Promise.all(ports.map(ask)));
	const again = net.createServer((c) => c.end("the main thread")).listen(ports[0], "127.0.0.1");
	await once(again, "listening");
	console.log("its port again", await ask(ports[0]));
	again.close();
	await servers[1].terminate();
	console.log("done");
})();
