// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Junyi-99
// https and tls on the guest's sockets: a local server with a certificate from CERT_DIR (default /certs; skipped without),
// then the outside world (EXTERNAL=1: example.com through fetch, https.get and dns.lookup).
const fs = require("fs");
const dir = process.env.CERT_DIR || "/certs";
const log = (...a) => console.log(...a);
let key, cert;
try { key = fs.readFileSync(dir + "/key.pem"); cert = fs.readFileSync(dir + "/cert.pem"); } catch { log("no certificate in " + dir + ": skipped"); process.exit(0); }
const https = require("https"), tls = require("tls"), dns = require("dns");
(async () => {
	const server = https.createServer({ key, cert }, (req, res) => { res.end("secure " + req.url + " " + (req.socket.encrypted ? "enc" : "plain")); });
	await new Promise((r) => server.listen(0, "127.0.0.1", r));
	const port = server.address().port;
	await new Promise((resolve) => {
		https.get({ host: "127.0.0.1", port, path: "/a", ca: cert, servername: "localhost" }, (res) => {
			const sock = res.socket; let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => { log("https.get", res.statusCode, b, sock.encrypted, sock.authorized); resolve(); });
		}).on("error", (e) => { log("error", e.code); resolve(); });
	});
	await new Promise((resolve) => {
		https.get({ host: "127.0.0.1", port, path: "/b" }, () => resolve()).on("error", (e) => { log("untrusted:", e.code); resolve(); });
	});
	await new Promise((resolve) => {
		const s = tls.connect({ host: "127.0.0.1", port, ca: cert, servername: "localhost" }, () => {
			log("tls connected", s.authorized, s.getProtocol());
			s.end("GET /raw HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
		});
		let all = "";
		s.on("data", (d) => (all += d));
		s.on("close", () => { log("tls raw", all.split("\r\n")[0], /secure \/raw/.test(all)); resolve(); });
	});
	await new Promise((r) => server.close(r));
	if (process.env.EXTERNAL) {
		const r = await fetch("https://example.com/");
		const t = await r.text();
		log("fetch example.com", r.status, r.headers.get("content-type"), /Example Domain/.test(t));
		await new Promise((resolve) => https.get("https://example.com/", (res) => { let n = 0; res.on("data", (c) => (n += c.length)); res.on("end", () => { log("https.get example.com", res.statusCode, n > 100); resolve(); }); }));
		await new Promise((resolve) => dns.lookup("example.com", (e, a, f) => { log("dns.lookup", !!a, f); resolve(); }));
		log("dns.promises", typeof (await require("dns").promises.lookup("example.com")).address);
	}
	log("done");
})();
