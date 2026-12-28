// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Junyi-99
// net in the guest: a TCP echo server and client in one program, a UNIX socket, errors, big transfers.
const net = require("net");
const log = (...a) => console.log(...a);
const steps = [];
const step = (n, f) => steps.push([n, f]);

step("isIP", (done) => {
	log(net.isIP("1.2.3.4"), net.isIP("::1"), net.isIP("nope"), net.isIPv4("1.2.3.4"), net.isIPv6("1.2.3.4"));
	done();
});
step("echo", (done) => {
	const server = net.createServer((s) => {
		log("server conn", s.remoteAddress === s.localAddress || typeof s.remoteAddress, typeof s.remotePort, s.remoteFamily);
		s.pipe(s);
	});
	server.listen(0, "127.0.0.1", () => {
		const a = server.address();
		log("listening", a.address, a.family, typeof a.port, server.listening);
		const c = net.connect(a.port, "127.0.0.1", () => {
			log("client connected", c.remoteAddress, c.remotePort === a.port, c.remoteFamily);
			c.write("hello ");
			c.end("world");
		});
		let got = "";
		c.setEncoding("utf8").on("data", (d) => (got += d));
		c.on("end", () => log("client end", got));
		c.on("close", (hadErr) => {
			log("client close", hadErr);
			server.close(() => { log("server closed"); done(); });
		});
	});
});
step("default host listen + localhost", (done) => {
	const server = net.createServer((s) => { s.end("bye\n"); });
	server.listen(0, () => {
		const a = server.address();
		log("any", typeof a.address, a.family.startsWith("IPv"));
		const c = net.connect({ port: a.port, host: "localhost" });
		let got = "";
		c.on("data", (d) => (got += d));
		c.on("close", () => { log("localhost got", JSON.stringify(got)); server.close(done); });
	});
});
step("ECONNREFUSED", (done) => {
	const c = net.connect(1, "127.0.0.1");
	c.on("error", (e) => { log("error", e.message, e.code, e.errno, e.syscall, e.address, e.port); });
	c.on("close", (h) => { log("close", h); done(); });
});
step("ENOTFOUND", (done) => {
	const c = net.connect(80, "no-such-host.invalid");
	c.on("error", (e) => log("error", e.code, e.syscall, e.hostname));
	c.on("close", () => done());
});
step("EADDRINUSE", (done) => {
	const a = net.createServer().listen(0, "127.0.0.1", () => {
		const b = net.createServer();
		b.on("error", (e) => { log("listen error", e.code, e.syscall, e.errno, e.message.replace(/:\d+$/, ":PORT")); a.close(done); });
		b.listen(a.address().port, "127.0.0.1");
	});
});
step("big transfer", (done) => {
	const N = 5 * 1024 * 1024;
	const server = net.createServer((s) => {
		let n = 0;
		s.on("data", (d) => (n += d.length));
		s.on("end", () => { log("server got", n); s.end(String(n)); });
	});
	server.listen(0, "127.0.0.1", () => {
		const c = net.connect(server.address().port, "127.0.0.1");
		const chunk = Buffer.alloc(65536, 7);
		let sent = 0, reply = "";
		(function w() {
			while (sent < N) {
				sent += chunk.length;
				if (!c.write(chunk)) return c.once("drain", w);
			}
			c.end();
		})();
		c.on("data", (d) => (reply += d));
		c.on("close", () => { log("client reply", reply); server.close(done); });
	});
});
step("unix socket", (done) => {
	const p = "/tmp/net-basic-" + process.pid + ".sock";
	const server = net.createServer((s) => s.end("unix hi"));
	server.listen(p, () => {
		log("unix addr", server.address() === p);
		const c = net.connect(p);
		let got = "";
		c.on("data", (d) => (got += d));
		c.on("close", () => { log("unix got", got); server.close(() => { try { require("fs").unlinkSync(p); } catch {} done(); }); });
	});
});
step("half open / allowHalfOpen", (done) => {
	const server = net.createServer({ allowHalfOpen: true }, (s) => {
		s.on("data", () => {});
		s.on("end", () => { s.end("after end"); });
	});
	server.listen(0, "127.0.0.1", () => {
		const c = net.connect(server.address().port, "127.0.0.1", () => c.end("x"));
		let got = "";
		c.on("data", (d) => (got += d));
		c.on("close", () => { log("halfopen", got); server.close(done); });
	});
});
step("timeout + destroy", (done) => {
	const server = net.createServer((s) => { s.on("error", () => {}); });
	server.listen(0, "127.0.0.1", () => {
		const c = net.connect(server.address().port, "127.0.0.1");
		c.setTimeout(100, () => { log("timeout fired"); c.destroy(); });
		c.on("close", () => { log("destroyed", c.destroyed); server.close(done); });
	});
});
step("connections", (done) => {
	const server = net.createServer((s) => { s.end(); });
	server.listen(0, "127.0.0.1", () => {
		let n = 0;
		for (let i = 0; i < 20; i++) {
			const c = net.connect(server.address().port, "127.0.0.1");
			c.resume();
			c.on("close", () => { if (++n === 20) { log("20 closed"); server.close(done); } });
		}
	});
});
step("unref", (done) => {
	const server = net.createServer().listen(0);
	server.unref();
	log("unref server ok");
	done();
});
(async () => {
	for (const [n, f] of steps) { log("--", n); await new Promise((r) => f(r)); }
	log("done");
})();
