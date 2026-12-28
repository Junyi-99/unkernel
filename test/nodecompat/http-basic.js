// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Junyi-99
// http in the guest: a server and a client in one program (keep-alive, chunked, POST bodies, errors).
const http = require("http");
const log = (...a) => console.log(...a);

const server = http.createServer((req, res) => {
	const url = new URL(req.url, "http://x");
	if (url.pathname === "/") {
		res.setHeader("Content-Type", "text/plain");
		res.end("hello " + req.method + " " + req.httpVersion);
	} else if (url.pathname === "/json") {
		res.writeHead(200, { "Content-Type": "application/json", "X-Custom": ["a", "b"] });
		res.end(JSON.stringify({ ok: true, q: url.searchParams.get("q") }));
	} else if (url.pathname === "/echo") {
		const chunks = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			const body = Buffer.concat(chunks);
			res.writeHead(201, { "Content-Type": "text/plain", "X-Len": body.length });
			res.end(body);
		});
	} else if (url.pathname === "/chunked") {
		res.write("one,");
		setTimeout(() => { res.write("two,"); res.end("three"); }, 20);
	} else if (url.pathname === "/stream") {
		let n = 0;
		const iv = setInterval(() => { res.write("x".repeat(1000)); if (++n === 3000) { clearInterval(iv); res.end(); } }, 0);
	} else if (url.pathname === "/status") {
		res.statusCode = 404;
		res.statusMessage = "Nope";
		res.end();
	} else if (url.pathname === "/headers") {
		res.end(JSON.stringify({ host: req.headers.host, ua: req.headers["user-agent"], conn: req.headers.connection, raw: req.rawHeaders.length, x: req.headers["x-multi"] }));
	} else if (url.pathname === "/head") {
		res.setHeader("X-Head", "1");
		res.end("not sent");
	} else if (url.pathname === "/slow") {
		setTimeout(() => res.end("slow"), 200);
	} else if (url.pathname === "/204") {
		res.writeHead(204);
		res.end();
	} else if (url.pathname === "/destroy") {
		req.socket.destroy();
	} else {
		res.writeHead(404);
		res.end("nf");
	}
});

function get(path, opts = {}) {
	return new Promise((resolve, reject) => {
		let port;
		const req = http.request({ host: "127.0.0.1", port: server.address().port, path, ...opts }, (res) => {
			port = res.socket.localPort;
			const chunks = [];
			res.on("data", (c) => chunks.push(c));
			res.on("end", () => resolve({ status: res.statusCode, msg: res.statusMessage, headers: res.headers, body: Buffer.concat(chunks), port }));
		});
		req.on("error", reject);
		if (opts.body !== undefined) req.end(opts.body); else req.end();
	});
}

(async () => {
	await new Promise((r) => server.listen(0, "127.0.0.1", r));
	let r = await get("/");
	log("GET /", r.status, r.msg, String(r.body), r.headers["content-type"], r.headers["content-length"], r.headers.connection, r.headers["transfer-encoding"], !!r.headers.date);
	r = await get("/json?q=a%20b");
	log("json", r.status, String(r.body), r.headers["x-custom"], r.headers["content-length"]);
	r = await get("/echo", { method: "POST", body: "posted data" });
	log("post", r.status, String(r.body), r.headers["x-len"]);
	r = await get("/echo", { method: "POST", body: Buffer.alloc(1 << 20, 65) });
	log("post 1MB", r.status, r.body.length, r.headers["x-len"]);
	r = await get("/chunked");
	log("chunked", r.status, String(r.body), r.headers["transfer-encoding"], r.headers["content-length"]);
	r = await get("/stream");
	log("stream", r.status, r.body.length);
	r = await get("/status");
	log("status", r.status, r.msg, r.headers["content-length"]);
	r = await get("/headers", { headers: { "X-Multi": "1", "user-agent": "tester" } });
	log("headers", String(r.body).replace(/:\d+/, ":PORT"));
	r = await get("/head", { method: "HEAD" });
	log("head", r.status, r.body.length, r.headers["x-head"], r.headers["content-length"]);
	r = await get("/204");
	log("204", r.status, r.body.length, r.headers["content-length"]);
	r = await get("/missing");
	log("404", r.status, String(r.body));
	r = await get("/", { agent: false });
	log("agent false", r.status, r.headers.connection);
	r = await get("/", { agent: new http.Agent({ keepAlive: true }) });
	log("agent keepalive", r.status, r.headers.connection);
	// keep-alive reuse: sockets used
	const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
	const ports = new Set();
	for (let i = 0; i < 5; i++) {
		r = await get("/", { agent });
		ports.add(r.port);
	}
	log("keepalive same socket", ports.size === 1);
	// queueing with maxSockets 1
	const rs = await Promise.all([get("/slow", { agent }), get("/slow", { agent }), get("/", { agent })]);
	log("queued", rs.map((x) => String(x.body)).join(","));
	agent.destroy();
	// http.get with url string and callback
	await new Promise((resolve) => {
		http.get(`http://127.0.0.1:${server.address().port}/json`, (res) => { res.setEncoding("utf8"); let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => { log("http.get url", res.statusCode, b); resolve(); }); });
	});
	// error cases
	await get("/destroy").catch((e) => log("destroyed ->", e.code, e.message));
	await new Promise((resolve) => {
		const q = http.get({ host: "127.0.0.1", port: 1, path: "/" });
		q.on("error", (e) => { log("refused", e.code, e.syscall, e.message); resolve(); });
	});
	await new Promise((resolve) => {
		const q = http.get({ host: "127.0.0.1", port: server.address().port, path: "/slow" });
		q.setTimeout(50, () => { log("req timeout"); q.destroy(); });
		q.on("error", (e) => { log("after destroy", e.code); resolve(); });
	});
	await new Promise((resolve) => {
		const q = http.get({ host: "127.0.0.1", port: server.address().port, path: "/slow" });
		q.on("error", (e) => { log("aborted", e.code, e.message); resolve(); });
		setTimeout(() => q.destroy(), 30);
	});
	log("invalid protocol:", (() => { try { http.get("https://x.invalid/"); } catch (e) { return e.code; } })());
	log("invalid header:", (() => { try { http.get({ port: 1, headers: { "bad name": "x" } }); } catch (e) { return e.code; } })());
	log("methods", http.METHODS.length > 30, http.STATUS_CODES[418], typeof http.globalAgent, http.maxHeaderSize);
	// raw pipelined requests
	await new Promise((resolve) => {
		const net = require("net");
		const c = net.connect(server.address().port, "127.0.0.1", () => {
			c.write("GET / HTTP/1.1\r\nHost: x\r\n\r\nGET /json HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
		});
		let all = "";
		c.on("data", (d) => (all += d));
		c.on("close", () => {
			const n = (all.match(/HTTP\/1\.1 200 OK/g) || []).length;
			log("pipelined responses", n, /hello GET 1\.1/.test(all), /"ok":true/.test(all));
			resolve();
		});
	});
	// HTTP/1.0 client
	await new Promise((resolve) => {
		const net = require("net");
		const c = net.connect(server.address().port, "127.0.0.1", () => c.write("GET / HTTP/1.0\r\n\r\n"));
		let all = "";
		c.on("data", (d) => (all += d));
		c.on("close", () => { log("http1.0", all.split("\r\n")[0], /connection: close/i.test(all), /transfer-encoding/i.test(all)); resolve(); });
	});
	// bad request
	await new Promise((resolve) => {
		const net = require("net");
		const c = net.connect(server.address().port, "127.0.0.1", () => c.write("NOT HTTP\r\n\r\n"));
		let all = "";
		c.on("data", (d) => (all += d));
		c.on("close", () => { log("bad request:", all.split("\r\n")[0]); resolve(); });
	});
	server.close(() => log("closed"));
	server.closeAllConnections();
})();
