// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Junyi-99
// Latency of one HTTP round trip over the guest's loopback (keep-alive client and server in one program; not diffed).
const http = require("http");
const server = http.createServer((req, res) => res.end("ok"));
server.listen(0, "127.0.0.1", async () => {
	const agent = new http.Agent({ keepAlive: true });
	const get = () => new Promise((resolve) => http.get({ port: server.address().port, host: "127.0.0.1", agent }, (r) => { r.resume(); r.on("end", resolve); }));
	await get();
	const N = 200;
	let t = process.hrtime.bigint();
	for (let i = 0; i < N; i++) await get();
	console.log("http keep-alive round trip:", (Number(process.hrtime.bigint() - t) / 1e6 / N).toFixed(2), "ms");
	t = process.hrtime.bigint();
	for (let i = 0; i < 50; i++) await new Promise((resolve) => http.get({ port: server.address().port, host: "127.0.0.1", agent: false }, (r) => { r.resume(); r.on("end", resolve); }));
	console.log("http new connection each:", (Number(process.hrtime.bigint() - t) / 1e6 / 50).toFixed(2), "ms");
	agent.destroy();
	server.close();
});
