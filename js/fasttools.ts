// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// `--fast-tools`: sort and grep as host commands, run by the host's engine
// instead of the guest's emulated busybox. A guest process that runs them is
// started and fed by kwcmd (core/commands.ts), so a call costs a couple of
// milliseconds; what busybox needs more than that for (a sort of thousands of
// lines, a grep through a large file) is done much faster here. Only the
// common subset is done here, with busybox's behavior; any other option or
// pattern runs the guest's own tool, with the process's stdio: it is decided
// from the arguments alone, before anything is read.

import { EV, type SpawnSpec } from "./nodecompat/svc.ts";
import { spawnArgs } from "./nodecompat/svc.ts";
import { Args, OP } from "./nodecompat/protocol.ts";
import type { HostCommand, HostCommandContext } from "./core/commands.ts";

const FSOP_SPAWN = 30;
const ERRMSG: Record<number, string> = { 2: "No such file or directory", 13: "Permission denied", 21: "Is a directory", 20: "Not a directory" };

/** The guest's own tool: the next one on PATH after kwcmd's directory, with this process's stdio. */
async function runGuest(ctx: HostCommandContext, name: string): Promise<number> {
	if (!ctx.svc || !ctx.fsCall) throw new Error(`${name}: needs a guest whose kwcmd has the process service (protocol version 3)`);
	const env = { ...ctx.env, PATH: (ctx.env.PATH ?? "/usr/bin:/bin").split(":").filter((d) => d !== "/run/kw/bin").join(":") };
	const spec: SpawnSpec = { file: name, args: [name, ...ctx.args], env, cwd: ctx.cwd, stdio: [2, 2, 2] };
	const done = new Promise<number>((resolve) => {
		ctx.svc!.onEvent((p) => {
			if (p.length >= 10 && new DataView(p.buffer, p.byteOffset).getUint32(0, true) === 1 && p[4] === EV.EXIT) {
				const val = new DataView(p.buffer, p.byteOffset).getInt32(6, true);
				resolve(p[5] ? 128 + val : val);
			}
		});
	});
	const a = new Args().u32(1);
	spawnArgs(a, spec);
	const r = await ctx.fsCall(FSOP_SPAWN, a.done());
	if (r.errno) throw new Error(`${name}: could not run the guest's: errno ${r.errno}`);
	return done;
}

/** A file of the guest, whole. */
async function readGuestFile(ctx: HostCommandContext, path: string): Promise<Uint8Array | number> {
	const abs = path.startsWith("/") ? path : `${ctx.cwd}/${path}`;
	const o = await ctx.fsCall!(OP.OPEN, new Args().str(abs).u32(0).u32(0).done());
	if (o.errno) return o.errno;
	const fd = new DataView(o.data.buffer, o.data.byteOffset).getInt32(0, true);
	const parts: Uint8Array[] = [];
	let errno = 0;
	for (;;) {
		const r = await ctx.fsCall!(OP.READ, new Args().u32(fd).u32(60000).i64(-1).done());
		if (r.errno) {
			errno = r.errno;
			break;
		}
		if (!r.data.length) break;
		parts.push(r.data.slice());
	}
	await ctx.fsCall!(OP.CLOSE, new Args().u32(fd).done());
	return errno || Buffer.concat(parts);
}

async function readStdin(ctx: HostCommandContext): Promise<Uint8Array> {
	const parts: Uint8Array[] = [];
	for await (const c of ctx.stdin as unknown as AsyncIterable<Uint8Array>) parts.push(c);
	return Buffer.concat(parts);
}

/** Bytes as a string of one char each: comparing such strings is comparing bytes, as busybox does. */
const bin = (b: Uint8Array) => Buffer.from(b.buffer, b.byteOffset, b.length).toString("latin1");

/** The inputs: the files or stdin, concatenated; the errno and name of one that could not be read. */
async function readInputs(ctx: HostCommandContext, files: string[]): Promise<{ data: string; bad?: [number, string] }> {
	const parts: string[] = [];
	for (const f of files.length ? files : ["-"]) {
		const b = f === "-" ? await readStdin(ctx) : await readGuestFile(ctx, f);
		if (typeof b === "number") return { data: parts.join(""), bad: [b, f] };
		// Each input's last line ends there, newline or not.
		const t = bin(b);
		parts.push(t && !t.endsWith("\n") ? `${t}\n` : t);
	}
	return { data: parts.join("") };
}

const lines = (s: string): string[] => {
	if (!s) return [];
	const l = s.split("\n");
	if (l[l.length - 1] === "") l.pop();
	return l;
};
const out = (l: string[]): Uint8Array => (l.length ? Buffer.from(`${l.join("\n")}\n`, "latin1") : new Uint8Array(0));

// -- sort ------------------------------------------------------------------------
const sort: HostCommand = async (ctx) => {
	const opt = { r: false, n: false, u: false };
	const files: string[] = [];
	let ok = true, dashes = false;
	for (const a of ctx.args) {
		if (dashes || a === "-" || !a.startsWith("-")) files.push(a);
		else if (a === "--") dashes = true;
		else if (/^-[rnu]+$/.test(a)) for (const c of a.slice(1)) opt[c as "r" | "n" | "u"] = true;
		else ok = false;
	}
	if (!ok) return runGuest(ctx, "sort");
	const { data, bad } = await readInputs(ctx, files);
	if (bad) {
		await ctx.stderr.getWriter().write(`sort: ${bad[1]}: ${ERRMSG[bad[0]] ?? `error ${bad[0]}`}\n`);
		return 2;
	}
	let l = lines(data);
	const num = (s: string): number => {
		const m = /^[ \t\n\v\f\r]*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/.exec(s);
		return m ? Number(m[1]) : 0;
	};
	const keys = opt.n ? new Map(l.map((s) => [s, num(s)] as const)) : undefined;
	const cmp = (a: string, b: string): number => {
		let c = 0;
		if (keys) c = keys.get(a)! - keys.get(b)!;
		else c = a < b ? -1 : a > b ? 1 : 0;
		if (c === 0 && keys) c = a < b ? -1 : a > b ? 1 : 0;
		return opt.r ? -c : c;
	};
	l.sort(cmp);
	if (opt.u) l = l.filter((s, i) => i === 0 || (keys ? keys.get(s) !== keys.get(l[i - 1]!) : s !== l[i - 1]));
	return write(ctx, out(l));
};

async function write(ctx: HostCommandContext, b: Uint8Array): Promise<number> {
	const w = ctx.stdout.getWriter();
	await w.write(b);
	w.releaseLock();
	return 0;
}

// -- grep ------------------------------------------------------------------------
/** A POSIX class as a JS character class body. */
const CLASSES: Record<string, string> = { alpha: "A-Za-z", digit: "0-9", alnum: "A-Za-z0-9", upper: "A-Z", lower: "a-z", space: " \\t\\n\\v\\f\\r", punct: "!-\\/:-@\\[-`{-~", xdigit: "0-9A-Fa-f", blank: " \\t" };

/** A pattern as a JS RegExp source, or undefined when it has anything that is not the same in both. */
function toRegex(p: string, ere: boolean): string | undefined {
	let s = "";
	for (let i = 0; i < p.length; i++) {
		const c = p[i]!;
		if (c === "\\") return undefined;
		if (c === "[") {
			// A bracket expression: ^ first, ] first, ranges, [:class:]
			let j = i + 1, body = "";
			if (p[j] === "^") (body += "^"), j++;
			if (p[j] === "]") (body += "\\]"), j++;
			for (; j < p.length && p[j] !== "]"; j++) {
				if (p[j] === "[") {
					const m = /^\[:([a-z]+):\]/.exec(p.slice(j));
					if (!m || !CLASSES[m[1]!]) return undefined;
					body += CLASSES[m[1]!];
					j += m[0].length - 1;
				} else if (p[j] === "\\" || p[j] === "/") body += `\\${p[j]}`;
				else body += p[j];
			}
			if (j >= p.length) return undefined;
			s += `[${body}]`;
			i = j;
		} else if (c === "*") {
			// At the start of a BRE it is a literal; in an ERE it is an error: busybox decides.
			if (!s || s.endsWith("(") || s.endsWith("|") || s === "^") return undefined;
			s += c;
		} else if (".^$".includes(c)) s += c;
		else if ("+?(){}|".includes(c)) {
			if (!ere) s += `\\${c}`;
			else if (c === "{") return undefined;
			else s += c;
		} else if ("/-".includes(c)) s += c === "/" ? "\\/" : c;
		else s += c;
	}
	return s;
}

const grep: HostCommand = async (ctx) => {
	const o = { c: false, v: false, i: false, n: false, q: false, l: false, H: false, h: false, F: false, E: false, w: false, x: false, s: false };
	let patterns: string[] | undefined;
	const files: string[] = [];
	let ok = true, dashes = false;
	const a = ctx.args;
	for (let i = 0; i < a.length; i++) {
		const x = a[i]!;
		if (dashes || x === "-" || !x.startsWith("-")) {
			if (!dashes && patterns === undefined && x !== "-") patterns = [x];
			else files.push(x);
		} else if (x === "--") dashes = true;
		else if (x === "-e" && i + 1 < a.length) (patterns ??= []).push(a[++i]!);
		else if (/^-[cvinqlHhFEwxs]+$/.test(x)) for (const c of x.slice(1)) o[c as keyof typeof o] = true;
		else ok = false;
	}
	if (!ok || !patterns) return runGuest(ctx, "grep");
	// Whole words and lines, and a pattern that is a newline-separated list, are the guest's.
	let source: string[] = [];
	for (const p of patterns) {
		if (p.includes("\n") || p === "") return runGuest(ctx, "grep");
		const src = o.F ? p.replace(/[.*+?^${}()|[\]\\\/]/g, "\\$&") : toRegex(p, o.E);
		if (src === undefined) return runGuest(ctx, "grep");
		source.push(src);
	}
	let re: RegExp;
	try {
		let body = source.length > 1 ? source.map((s) => `(?:${s})`).join("|") : source[0]!;
		if (o.x) body = `^(?:${body})$`;
		else if (o.w) body = `(?<![A-Za-z0-9_])(?:${body})(?![A-Za-z0-9_])`;
		re = new RegExp(body, o.i ? "i" : "");
	} catch {
		return runGuest(ctx, "grep");
	}
	const names = o.H || (files.length > 1 && !o.h);
	const outLines: string[] = [];
	let matched = false, status = 1;
	for (const f of files.length ? files : ["-"]) {
		const b = f === "-" ? await readStdin(ctx) : await readGuestFile(ctx, f);
		if (typeof b === "number") {
			if (!o.s) await ctx.stderr.getWriter().write(`grep: ${f}: ${ERRMSG[b] ?? `error ${b}`}\n`);
			status = 2;
			continue;
		}
		const name = f === "-" ? "(standard input)" : f;
		let count = 0;
		const ls = lines(bin(b));
		for (let i = 0; i < ls.length; i++) {
			if (re.test(ls[i]!) === o.v) continue;
			count++;
			matched = true;
			if (o.q) return write(ctx, new Uint8Array(0)).then(() => 0);
			if (o.l) break;
			if (!o.c) outLines.push(`${names ? `${name}:` : ""}${o.n ? `${i + 1}:` : ""}${ls[i]}`);
		}
		if (o.l) {
			if (count) outLines.push(name);
		} else if (o.c) outLines.push(`${names ? `${name}:` : ""}${count}`);
	}
	await write(ctx, out(outLines));
	if (status === 2 && !(o.q && matched)) return 2;
	return matched ? 0 : 1;
};

/** The commands of --fast-tools. */
export function fastTools(): Record<string, HostCommand> {
	return { sort, grep };
}
