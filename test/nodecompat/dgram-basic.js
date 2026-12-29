// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// dgram inside the guest, for what Node's own tests leave out: the biggest
// datagrams, a program that is too busy to receive, errors that come back
// from the network, a child that takes over a socket.
"use strict";
const assert = require("assert");
const { AsyncLocalStorage } = require("async_hooks");
const { spawn } = require("child_process");
const dgram = require("dgram");
const { once } = require("events");
const os = require("os");

let failed = 0;
async function step(name, fn) {
	try {
		await Promise.race([fn(), new Promise((_, no) => setTimeout(no, 10000, new Error("timed out")).unref())]);
		console.log(`ok   ${name}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${name}: ${e.stack}`);
	}
}
const bound = async (options = "udp4") => {
	const s = dgram.createSocket(options);
	s.bind(0, "127.0.0.1");
	await once(s, "listening");
	return s;
};
const send = (s, ...a) => new Promise((yes, no) => s.send(...a, (e, n) => (e ? no(e) : yes(n))));

if (process.argv[2] === "child") {
	const s = dgram.createSocket("udp4");
	s.bind({ fd: 3 });
	s.on("message", (m, from) => s.send(`child got ${m}`, from.port, from.address, () => s.close()));
} else (async () => {
	await step("sizes around what fits a frame, and the biggest", async () => {
		const a = await bound(), b = await bound({ type: "udp4", recvBufferSize: 1 << 20 });
		for (const n of [0, 1, 59999, 60000, 60001, 65507]) {
			const data = Buffer.alloc(n, "abcdefg");
			const got = once(b, "message");
			assert.strictEqual(await send(a, [data.subarray(0, n >> 1), data.subarray(n >> 1)], b.address().port), n);
			const [m, from] = await got;
			assert(m.equals(data), `${n} bytes differ`);
			assert.deepStrictEqual(from, { address: "127.0.0.1", family: "IPv4", port: a.address().port, size: n });
		}
		for (const n of [65508, 65536, 200000]) await assert.rejects(send(a, Buffer.alloc(n), b.address().port), { code: "EMSGSIZE", syscall: "send" });
		a.close(), b.close();
	});
	await step("no more waits for a busy program than its share", async () => {
		const a = await bound(), b = await bound();
		let n = 0;
		b.on("message", () => n++);
		const all = [];
		for (let i = 0; i < 3000; i++) all.push(send(a, Buffer.alloc(1000), b.address().port));
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
		await Promise.all(all);
		await new Promise((r) => setTimeout(r, 500));
		assert(n > 100 && n < 3000, `${n} of 3000 came`);
		const last = n;
		await send(a, "x", b.address().port);
		await once(b, "message");
		assert.strictEqual(n, last + 1);
		console.log(`     (${last} of 3000 came)`);
		a.close(), b.close();
	});
	await step("many, one after the other", async () => {
		const a = await bound(), b = await bound();
		b.on("message", (m, from) => b.send(m, from.port, from.address));
		const t = performance.now();
		for (let i = 0; i < 2000; i++) {
			a.send(String(i), b.address().port);
			assert.strictEqual(String((await once(a, "message"))[0]), String(i));
		}
		console.log(`     (${((performance.now() - t) / 2000).toFixed(2)} ms each)`);
		a.close(), b.close();
	});
	await step("connection refused", async () => {
		const gone = await bound(), a = await bound();
		const { port } = gone.address();
		gone.close();
		a.connect(port);
		await once(a, "connect");
		assert.strictEqual(a.remoteAddress().port, port);
		const error = once(a, "error");
		a.send("anyone?");
		assert.strictEqual((await error)[0].message, "recvmsg ECONNREFUSED");
		a.disconnect();
		assert.throws(() => a.remoteAddress(), { code: "ERR_SOCKET_DGRAM_NOT_CONNECTED" });
		a.close();
	});
	await step("options", async () => {
		const a = await bound();
		a.setRecvBufferSize(20000);
		assert.strictEqual(a.getRecvBufferSize(), 40000);
		a.setTTL(3), a.setMulticastTTL(0), a.setBroadcast(true), a.setMulticastInterface("127.0.0.1");
		assert.throws(() => a.setTTL(0), { code: "EINVAL", syscall: "setTTL" });
		a.addMembership("224.0.0.114", "127.0.0.1");
		assert.throws(() => a.addMembership("224.0.0.114", "127.0.0.1"), { code: "EADDRINUSE" });
		a.dropMembership("224.0.0.114", "127.0.0.1");
		a.close();
	});
	await step("multicast", async () => {
		const b = dgram.createSocket({ type: "udp4", reuseAddr: true }), a = await bound();
		b.bind(0, "224.0.0.114");
		await once(b, "listening");
		b.addMembership("224.0.0.114", "127.0.0.1");
		a.setMulticastInterface("127.0.0.1");
		const got = once(b, "message");
		await send(a, "all", b.address().port, "224.0.0.114");
		assert.strictEqual(String((await got)[0]), "all");
		a.close(), b.close();
	});
	await step("a message in the context the socket was made in", async () => {
		const als = new AsyncLocalStorage();
		const b = als.run("made here", () => dgram.createSocket("udp4"));
		const seen = new Promise((r) => b.on("message", () => r(als.getStore())));
		b.bind(0, "127.0.0.1");
		await once(b, "listening");
		b.send("x", b.address().port);
		assert.strictEqual(await seen, "made here");
		b.close();
	});
	await step("a child takes over the socket", async () => {
		const s = await bound(), a = await bound();
		const { port } = s.address();
		const child = spawn(process.execPath, [__filename, "child"], { stdio: ["ignore", "inherit", "inherit", s._handle.fd] });
		s.close();
		const got = once(a, "message");
		await send(a, "hello", port, "127.0.0.1");
		assert.strictEqual(String((await got)[0]), "child got hello");
		assert.strictEqual((await once(child, "exit"))[0], 0);
		a.close();
		assert.throws(() => dgram.createSocket("udp4").bind({ fd: 1000 }), { code: "ERR_INVALID_FD_TYPE" });
	});
	await step("the guest's interfaces", async () => {
		assert.deepStrictEqual(os.networkInterfaces().lo?.[0], { address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: true, cidr: "127.0.0.1/8" });
	});
	console.log(failed ? `${failed} failed` : "all good");
	process.exitCode = failed ? 1 : 0;
})();
