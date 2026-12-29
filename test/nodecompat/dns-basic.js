// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// dns.Resolver against a name server in the same program: retries, other servers, answers over TCP. The output is compared with real Node's.
const dgram = require("dgram"), dns = require("dns"), net = require("net");

const name = (s) => Buffer.concat([...s.split(".").map((l) => Buffer.from([l.length, ...Buffer.from(l)])), Buffer.from([0])]);
const u16 = (...v) => Buffer.from(v.flatMap((n) => [n >> 8, n & 255]));
function answer(q, tcp) {
	const end = q.indexOf(0, 12) + 5, type = q.readUInt16BE(end - 4), question = q.subarray(12, end);
	const asked = question.subarray(0, -4).toString("latin1").replace(/[\0-\x1f]/g, ".").slice(1, -1);
	const rr = (t, data, ttl = 60) => Buffer.concat([u16(0xc00c, t, 1, 0, ttl, data.length), data]);
	const say = (flags, ...rrs) => Buffer.concat([q.subarray(0, 2), u16(flags, 1, rrs.length, 0, 0), question, ...rrs]);
	if (asked === "big.test") return tcp ? say(0x8180, ...Array.from({ length: 300 }, (_, i) => rr(1, Buffer.from([10, 0, i >> 8, i & 255])))) : say(0x8380);
	if (asked === "none.test") return say(0x8183);
	if (asked === "empty.test") return say(0x8180);
	if (asked === "fail.test") return say(0x8182);
	if (asked === "refused.test") return say(0x8185);
	if (asked === "alias.test") return say(0x8180, rr(5, name("real.test"), 5), Buffer.concat([name("real.test"), u16(1, 1, 0, 60, 4), Buffer.from([1, 2, 3, 4])]));
	const ptr = [rr(12, name("host.test")), rr(12, name("other.test"))], srv = rr(33, Buffer.concat([u16(1, 2, 3), name("srv.test")]));
	const naptr = rr(35, Buffer.concat([u16(10, 20), Buffer.from("\x01s\x07SIP+D2U\x00"), name("_sip._udp.test")])), caa = rr(257, Buffer.concat([Buffer.from([0, 5]), Buffer.from("issueca.test")]));
	const txt = [rr(16, Buffer.concat([Buffer.from([3]), Buffer.from("one"), Buffer.from([3]), Buffer.from("two")])), rr(16, Buffer.from("\x05h\xc3\xa9y!", "latin1"))];
	const soa = rr(6, Buffer.concat([name("ns.test"), name("me.test"), u16(0, 1, 0, 2, 0, 3, 0, 4, 0, 5)])), tlsa = rr(52, Buffer.from([3, 1, 1, 9, 8, 7])), mx = rr(15, Buffer.concat([u16(10), name("mail.test")]));
	const a = [rr(1, Buffer.from([1, 2, 3, 4])), rr(1, Buffer.from([1, 2, 3, 5]), 30)], aaaa = rr(28, Buffer.from("20010db8000000000000000000000001", "hex"));
	if (type === 255) return say(0x8180, caa, soa, naptr, ...ptr, srv, ...txt, rr(2, name("ns.test")), mx, aaaa, ...(asked === "alias2.test" ? [rr(5, name("real.test"))] : a));
	if (type === 12) return say(0x8180, ...ptr);
	if (type === 33) return say(0x8180, srv);
	if (type === 6) return say(0x8180, soa);
	if (type === 16) return say(0x8180, ...txt);
	if (type === 35) return say(0x8180, naptr);
	if (type === 257) return say(0x8180, caa);
	if (type === 52) return say(0x8180, tlsa);
	if (type === 15) return say(0x8180, mx);
	if (type === 28) return say(0x8180, aaaa);
	return say(0x8180, ...a);
}

const udp = dgram.createSocket("udp4"), silent = dgram.createSocket("udp4");
let ignored = 0;
silent.on("message", () => ignored++);
const tcp = net.createServer((s) => s.on("data", (d) => {
	const a = answer(d.subarray(2), true);
	s.write(u16(a.length));
	s.end(a);
}));
udp.on("message", (m, r) => udp.send(answer(m, false), r.port, r.address));

const show = async (what, p) => {
	try {
		console.log(what, JSON.stringify(await p, (_, v) => (v instanceof ArrayBuffer ? [...new Uint8Array(v)] : v)));
	} catch (e) {
		console.log(what, e.code, e.message);
	}
};
udp.bind(0, "127.0.0.1", () => tcp.listen(udp.address().port, "127.0.0.1", () => silent.bind(0, "127.0.0.1", async () => {
	const at = `127.0.0.1:${udp.address().port}`;
	const r = new dns.promises.Resolver({ timeout: 200, tries: 2 });
	r.setServers([at]);
	console.log("servers", r.getServers().length);
	await show("A", r.resolve4("a.test"));
	await show("A ttl", r.resolve4("a.test", { ttl: true }));
	await show("A alias", r.resolve4("alias.test", { ttl: true }));
	await show("CNAME", r.resolveCname("alias.test"));
	await show("AAAA", r.resolve6("a.test"));
	await show("MX", r.resolveMx("a.test"));
	await show("TXT", r.resolveTxt("a.test"));
	await show("NAPTR", r.resolveNaptr("a.test"));
	await show("CAA", r.resolveCaa("a.test"));
	await show("TLSA", r.resolveTlsa("a.test"));
	await show("PTR", r.resolvePtr("a.test"));
	await show("SRV", r.resolveSrv("a.test"));
	await show("SOA", r.resolveSoa("a.test"));
	await show("ANY", r.resolveAny("a.test"));
	await show("ANY of an alias", r.resolveAny("alias2.test"));
	await show("reverse", r.reverse("10.1.2.3"));
	await show("reverse 6", r.reverse("2001:db8::1"));
	for (const n of ["none", "empty", "fail", "refused"]) await show(n, r.resolve4(`${n}.test`));
	const big = await r.resolve4("big.test");
	console.log("over TCP", big.length, big[299]);
	await show("bad label", r.resolve4("a..test"));
	await show("many", Promise.all(Array.from({ length: 50 }, (_, i) => r.resolve4(`m${i}.test`))).then((all) => all.length));
	r.setServers([`127.0.0.1:${silent.address().port}`, at]);
	await show("second server", r.resolve4("a.test"));
	r.setServers([`127.0.0.1:1`, at]);
	await show("first refuses", r.resolve4("a.test"));
	r.setServers(["127.0.0.1:1"]);
	await show("refused", r.resolve4("a.test"));
	r.setServers([`127.0.0.1:${silent.address().port}`]);
	await show("silent", r.resolve4("a.test"));
	console.log("asked the silent one", ignored);
	const p = show("cancelled", r.resolve4("a.test"));
	r.cancel();
	await p;
	udp.close();
	tcp.close();
	silent.close();
})));
