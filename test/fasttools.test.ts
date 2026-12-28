// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Junyi-99
// --fast-tools (js/fasttools.ts) against the guest's own busybox: each
// command line runs twice on one kernel, with the host's tools first on
// PATH and without them, and must give the same stdout, stderr and status.
// UNKERNEL_TEST_KERNEL: another bundle than vendor/build's.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createKernel, type KernelHandle } from "../js/node.ts";
import { fastTools } from "../js/fasttools.ts";

const kernel = process.env.UNKERNEL_TEST_KERNEL ?? new URL("../vendor/build/bundle/unkernel.wasm", import.meta.url).pathname;
let vm: KernelHandle;

before(async () => {
	vm = await createKernel({ kernel, commands: fastTools(), log: () => {} });
	const r = await vm.exec("sh", ["-c", `mkdir /tmp/w && cd /tmp/w || exit 1
awk 'BEGIN{srand(7);for(i=0;i<3000;i++)printf "%d Line%d %s\\tx  y %d\\n",(i*7919)%3001,i%17,substr("abcdefghijklmnopqrstuvwxyz",1+int(rand()*20),5),int(rand()*1000)}' > d
/bin/busybox sort d > ds; head -n 700 ds > ds2; echo zz >> ds2
printf 'a1\\na2\\na3\\n' > a; printf 'b1\\n' > b; printf 'c1\\nc2' > nonl; : > empty
printf 'h\\303\\251llo\\nab\\n\\n\\377\\376x\\n' > utf; head -c 5000 /bin/busybox > bin
/bin/busybox gzip -c d > d.gz; cat d.gz d.gz > two.gz; printf 'not gzip' > bad.gz; seq 1 9 | awk '{print $1%3}' > dup`]);
	assert.equal(r.exitCode, 0, r.stderr);
});
after(() => vm?.stop());

const CASES: Record<string, string[]> = {
	sort: ["sort d", "sort -n d", "sort -rn d", "sort -u -k2,2 d", "sort -k2,2 -k1nr d", "sort -t L -k2 d", "sort d a nonl", "sort < d", "sort /nope", "sort -c ds", "sort -z d"],
	grep: ["grep Line1 d", "grep -c Line1 d", "grep -n '^1[0-9]* ' d", "grep nope d", "grep -iv line1 d", "grep -E 'Line(1|2) ' d", "grep -w Line1 d", "grep -l a1 a b", "grep a a b nonl", "grep -h a a b", "grep -F . d", "grep -e a1 -e a2 a", "grep -q a1 a", "grep a /nope a", "grep a /tmp", "cat a | grep 2", "grep -o Line. d", "grep -A1 a1 a", "grep -x a1 a", "grep x empty"],
	sed: ["sed s/Line/L/g d", "sed s/L/X/2 d", "sed -n /Line1/p d", "sed -n 3,5p d", "sed 2d a", "sed '$d' a", "sed -e 1d -e s/a/b/ a", "sed 's/\\(a\\)\\(.\\)/\\2\\1/' a", "sed s/c/d/ nonl", "sed y/ab/ba/ a", "sed 5q d"],
	text: ["tac d", "tac nonl a", "rev d", "rev nonl", "rev utf", "nl d", "nl utf", "nl nonl", "fold -w 7 d", "fold -w 3 nonl", "expand d", "unexpand d", "unexpand -a d", "seq 5", "seq 5 -1 1", "seq 2 3 11", "seq 3 1", "seq 0.5 2", "seq -w 8 11", "uniq dup", "uniq -c ds", "sort dup | uniq -c", "sort dup | uniq -d", "sort dup | uniq -u"],
	columns: ["cut -d' ' -f2 d", "cut -d' ' -f1,3- d", "cut -c2-4 d", "cut -b1 utf", "cut -s -d: -f1 d", "comm ds ds2", "comm -12 ds ds2", "comm -3 ds ds2"],
	paste: ["paste d d", "paste a b", "paste b a", "paste a b a", "paste b a b", "paste -d ,: a b a a", "paste -s a", "paste -s -d , a b", "paste -s a empty", "paste a empty", "paste a nonl", "cat a | paste - b", "cat b | paste a -", "mkfifo p; cat b > p & paste a p; rm p", "paste a /nope"],
	dumps: ["hexdump -C bin", "hexdump bin", "hd bin", "xxd bin", "xxd bin | xxd -r", "od bin", "od -c bin", "od -x bin", "od -b bin", "hexdump -C empty", "head -c 48 /dev/zero | hexdump -C"],
	gzip: ["gzip -c d | /bin/busybox gunzip -c", "zcat d.gz", "gunzip -c d.gz", "gzip -dc d.gz", "zcat two.gz", "zcat < d.gz", "zcat d.gz bad.gz", "zcat bad.gz", "zcat /nope", "cp d e; gzip e; ls e*; gunzip e.gz; ls e*; rm e"],
};

for (const [group, cases] of Object.entries(CASES)) test(`${group}: the output and the status of the guest's own`, async () => {
	const differ: string[] = [];
	for (const c of cases) {
		const run = (path: string) => vm.exec("sh", ["-c", `cd /tmp/w; PATH=${path}; { ${c}\n} 2>/dev/null | md5sum; { ${c}\n} >/tmp/out 2>/tmp/err; echo $?; cat /tmp/err; head -c 300 /tmp/out`]);
		const own = await run("/usr/bin:/bin:/usr/sbin:/sbin"), host = await run("/run/kw/bin:/usr/bin:/bin:/usr/sbin:/sbin");
		if (host.stdout !== own.stdout) differ.push(`${c}\n--- guest's\n${own.stdout}\n--- host's\n${host.stdout}`);
	}
	assert.equal(differ.length, 0, differ.join("\n\n"));
});

test("shuf gives the lines in some order; the tools are the host's", async () => {
	const r = await vm.exec("sh", ["-c", "cd /tmp/w; shuf d | sort | md5sum; sort d | md5sum; shuf -n 5 d | wc -l; command -v shuf"]);
	const [a, b, n, where] = r.stdout.trim().split("\n");
	assert.equal(a, b);
	assert.equal(n, "5");
	assert.equal(where, "/run/kw/bin/shuf");
});
