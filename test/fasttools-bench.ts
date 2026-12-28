// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Junyi-99
// Before/after speed of --fast-tools (js/fasttools.ts), in one command:
//
//   node test/fasttools-bench.ts [--cli-only | --browser-only] [--runs 3]
//                                [--lines 40000] [--only sort,grep] [--json FILE]
//
// What it measures: the time busybox's slow tools take in the guest on a
// text file (--lines lines, about 35 bytes each) with and without the host's
// implementations (before = busybox, after = the host's tool). Each command
// runs --runs times; the figure is the median wall time, read from the
// guest's own /proc/uptime (10 ms resolution), stdout going to /dev/null.
//
// Where: "cli" is `node js/cli.ts [--fast-tools]` (Node, the SMP kernel, 2 CPUs,
// 1536 MiB); "browser" is the page (`?fasttools=0|1`) served by Vite's dev
// server and driven in headless Google Chrome through the DevTools protocol
// (no test from web/test/ is run). The browser run needs `google-chrome` on
// PATH and web/node_modules; without them it is skipped with a note.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const argv = process.argv.slice(2);
const flag = (f: string) => argv.includes(f);
const opt = (f: string, d: string) => (argv.includes(f) ? argv[argv.indexOf(f) + 1]! : d);
const runs = Number(opt("--runs", "3"));
const lines = Number(opt("--lines", "40000"));
const only = opt("--only", "").split(",").filter(Boolean);
const root = path.resolve(import.meta.dirname, "..");

// [label, command]; "big" is the input, "big2" is big plus a line, "big.gz" is big gzipped.
const ALL: Array<[string, string]> = [
	["sort", "sort big"], ["sort -n", "sort -n big"], ["sort -k3", "sort -k3 big"], ["sort -u", "sort -u big"],
	["sort | uniq -c", "sort big | uniq -c"], ["grep -c", "grep -c 9999 big"], ["grep -E -c", "grep -E -c '9999|8888' big"],
	["sed s///g", "sed s/foo/X/g big"], ["sed -n /re/p", "sed -n /9999/p big"], ["sed -n 100,200p", "sed -n 100,200p big"],
	["cut -d' ' -f2,3", "cut -d' ' -f2,3 big"], ["cut -c1-10", "cut -c1-10 big"], ["paste", "paste big big2"],
	["uniq -c", "uniq -c big"], ["nl", "nl big"], ["comm", "comm big big2"], ["tac", "tac big"], ["rev", "rev big"],
	["expand", "expand big"], ["unexpand", "unexpand big"], ["fold -w 40", "fold -w 40 big"], ["shuf", "shuf big"],
	["seq 1 200000", "seq 1 200000"], ["hexdump -C", "hexdump -C big"], ["xxd", "xxd big"], ["od -c", "od -c big"],
	["od -x", "od -x big"], ["gzip -c", "gzip -c big"], ["zcat", "zcat big.gz"], ["gunzip -c", "gunzip -c big.gz"],
];
const TOOLS = ALL.filter(([n]) => !only.length || only.some((o) => n.split(/[ |]/)[0] === o));

/** The guest side: makes the input, then prints "RES <index> <ms>" per run. */
const guestScript = (dir: string) => `
mkdir -p ${dir} && cd ${dir} || exit 1
awk 'BEGIN{srand(7);for(i=0;i<${lines};i++)printf "line %d %s foo bar %d\\n", i, substr("abcdefghijklmnopqrstuvwxyz",1+int(rand()*20),5), int(rand()*100000)}' > big
cp big big2; echo x >> big2
/bin/busybox gzip -c big > big.gz
up() { cut -d' ' -f1 /proc/uptime; }
n=0
${TOOLS.map(([, c], i) => `r=0; while [ $r -lt ${runs} ]; do a=$(up); sh -c ${JSON.stringify(c)} >/dev/null 2>&1 </dev/null; b=$(up); awk -v a=$a -v b=$b 'BEGIN{printf "RES ${i} %d\\n", (b-a)*1000}'; r=$((r+1)); done`).join("\n")}
echo ALLDONE
`;

type Times = number[]; // median ms per TOOLS index
function parse(out: string): Times {
	const per: number[][] = TOOLS.map(() => []);
	for (const m of out.replace(/\r/g, "").matchAll(/^RES (\d+) (\d+)$/gm)) per[Number(m[1])]!.push(Number(m[2]));
	if (!/ALLDONE/.test(out)) throw new Error("the benchmark did not finish:\n" + out.slice(-600));
	return per.map((a) => a.sort((x, y) => x - y)[Math.floor(a.length / 2)] ?? NaN);
}

function runCli(fast: boolean): Times {
	const dir = mkdtempSync(path.join(os.tmpdir(), "ftb-"));
	try {
		writeFileSync(path.join(dir, "bench.sh"), guestScript("/tmp/w"));
		const r = spawnSync("node", ["js/cli.ts", "--mem", "1536", "--cpus", "2", ...(fast ? ["--fast-tools"] : []), "--mount", `${dir}:/g:ro`, "--timeout", "900",
			"--input", "{4}sh /g/bench.sh 2>&1 | grep -E '^(RES|ALLDONE)'; poweroff\n"], { cwd: root, encoding: "utf8", input: "", maxBuffer: 1 << 26 });
		return parse(r.stdout);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitPort(port: number, ms: number) {
	for (const end = Date.now() + ms; Date.now() < end; await sleep(300)) {
		if (await new Promise<boolean>((ok) => net.connect(port, "127.0.0.1").once("connect", function (this: net.Socket) { this.destroy(); ok(true); }).once("error", () => ok(false)))) return;
	}
	throw new Error(`nothing listens on port ${port}`);
}

/** Headless Chrome on the page, the benchmark run through window.KW.vm. */
async function runBrowser(url: string, ready: string): Promise<Times> {
	const profile = mkdtempSync(path.join(os.tmpdir(), "ftb-chrome-"));
	const chrome = spawn("google-chrome", ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
	try {
		const ws = await new Promise<string>((resolve) => {
			let log = "";
			chrome.stderr!.on("data", (d) => { log += d; const m = /DevTools listening on (ws:\S+)/.exec(log); if (m) resolve(m[1]!); });
		});
		const info = (await (await fetch(`http://127.0.0.1:${new URL(ws).port}/json`)).json()) as Array<{ type: string; webSocketDebuggerUrl: string }>;
		const sock = new WebSocket(info.find((t) => t.type === "page")!.webSocketDebuggerUrl);
		await new Promise((r) => (sock.onopen = r));
		let n = 0;
		const waiting = new Map<number, (m: any) => void>();
		sock.onmessage = (e) => { const m = JSON.parse(String(e.data)); waiting.get(m.id)?.(m); };
		const send = (method: string, params: object) => new Promise<any>((r) => { waiting.set(++n, r); sock.send(JSON.stringify({ id: n, method, params })); });
		const sh = async (script: string): Promise<{ code: number; out: string }> => {
			const m = await send("Runtime.evaluate", { awaitPromise: true, returnByValue: true, expression: `(async () => { const r = await window.KW.vm.exec("sh", ["-c", ${JSON.stringify(script)}]); const t = (v) => typeof v === "string" ? v : new TextDecoder().decode(v); return { code: r.exitCode, out: t(r.stdout) + t(r.stderr) }; })()` });
			if (m.result.exceptionDetails) throw new Error(m.result.exceptionDetails.exception?.description ?? "page error");
			return m.result.result.value;
		};
		await send("Page.navigate", { url });
		for (let i = 0; ; i++) {
			await sleep(1000);
			if ((await sh(ready).catch(() => undefined))?.code === 0) break;
			if (i > 90) throw new Error(`the guest did not get ready on ${url}`);
		}
		const b64 = Buffer.from(guestScript("/tmp/w")).toString("base64");
		await sh(`echo ${b64} | base64 -d > /tmp/bench.sh`);
		return parse((await sh("sh /tmp/bench.sh 2>&1 | grep -E '^(RES|ALLDONE)'")).out);
	} finally {
		const exited = new Promise((r) => chrome.once("exit", r));
		chrome.kill();
		await exited;
		rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
	}
}

function version(cmd: string, args: string[]): string {
	const r = spawnSync(cmd, args, { encoding: "utf8" });
	return r.error ? "not found" : r.stdout.trim().split("\n")[0]!;
}

// ---- report ----
const commit = version("git", ["-C", root, "rev-parse", "--short", "HEAD"]);
console.log(`unkernel --fast-tools benchmark  (commit ${commit})
What:   ${TOOLS.length} busybox tools on a ${lines}-line text file; before = busybox in the guest, after = the host's tool (js/fasttools.ts)
How:    median of ${runs} runs of each command, wall time from the guest's /proc/uptime, output to /dev/null
Host:   ${os.cpus()[0]?.model} x${os.cpus().length}, ${Math.round(os.totalmem() / 2 ** 30)} GiB, ${os.type()} ${os.release()}
Node:   ${process.version}`);

const results: Record<string, { before: Times; after: Times }> = {};
if (!flag("--browser-only")) {
	console.log("\nCLI: node js/cli.ts [--fast-tools], SMP kernel, 2 CPUs, 1536 MiB");
	results.cli = { before: runCli(false), after: runCli(true) };
}
if (!flag("--cli-only")) {
	const chromeVersion = version("google-chrome", ["--version"]);
	if (chromeVersion === "not found" || spawnSync("test", ["-d", path.join(root, "web/node_modules")]).status) {
		console.log("\nBrowser: skipped (needs google-chrome on PATH and web/node_modules; run pnpm install)");
	} else {
		console.log(`\nBrowser: ${chromeVersion}, headless, page from Vite's dev server (?fasttools=0 | 1)`);
		const port = 8788;
		let vite: ChildProcess | undefined;
		try {
			vite = spawn("node_modules/.bin/vite", ["--host", "127.0.0.1", "--port", String(port), "--strictPort"], { cwd: path.join(root, "web"), env: { ...process.env, KW_WISP: "/wisp/" }, stdio: "ignore" });
			await waitPort(port, 60000);
			const base = `http://127.0.0.1:${port}/`;
			results.browser = { before: await runBrowser(base, "true"), after: await runBrowser(base + "?fasttools=1", "test -x /run/kw/bin/sort") };
		} finally {
			vite?.kill();
		}
	}
}

const cols = Object.keys(results);
const head = ["tool".padEnd(18), ...cols.map((c) => `${c} before`.padStart(15) + "after".padStart(8) + "speedup".padStart(9))].join("");
console.log("\n" + head + "\n" + "-".repeat(head.length));
TOOLS.forEach(([name], i) => {
	console.log(name.padEnd(18) + cols.map((c) => {
		const b = results[c]!.before[i]!, a = results[c]!.after[i]!;
		return `${b} ms`.padStart(15) + `${a} ms`.padStart(8) + `${(b / Math.max(a, 1)).toFixed(1)}x`.padStart(9);
	}).join(""));
});
const jsonFile = opt("--json", "");
if (jsonFile) writeFileSync(jsonFile, JSON.stringify({ commit, lines, runs, tools: TOOLS.map(([n]) => n), results }, null, 2));
