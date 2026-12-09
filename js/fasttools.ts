// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// `--fast-tools`: busybox tools that are slow under emulation, as host
// commands run by the host's engine. A guest process that runs one is
// started and fed by kwcmd (core/commands.ts), so a call costs a couple of
// milliseconds; what busybox needs more than that for (a sort of thousands
// of lines, a hex dump, a sed over a large file) is done much faster here.
// Only the common subset of each tool is done here, with busybox's behavior;
// any other option or pattern runs the guest's own tool with the process's
// stdio. That is decided from the arguments alone, before anything is read.
// Nothing here is specific to a platform (Node or a browser).

import { EV, spawnArgs, type SpawnSpec } from "./nodecompat/svc.ts";
import { Args, OP } from "./nodecompat/protocol.ts";
import type { HostCommand, HostCommandContext } from "./core/commands.ts";

const FSOP_SPAWN = 30;
const ERRMSG: Record<number, string> = { 2: "No such file or directory", 13: "Permission denied", 21: "Is a directory", 20: "Not a directory" };

// -- the guest's own tool ---------------------------------------------------------
/** The next tool of that name on PATH after kwcmd's directory, with this process's stdio. */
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

// -- bytes and text ---------------------------------------------------------------
const concat = (parts: Uint8Array[]): Uint8Array => {
	if (parts.length === 1) return parts[0]!;
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let o = 0;
	for (const p of parts) (out.set(p, o), (o += p.length));
	return out;
};
/** Bytes as a string of one char each: comparing such strings is comparing bytes, as busybox does. */
const bin = (b: Uint8Array): string => {
	let s = "";
	for (let i = 0; i < b.length; i += 0x4000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x4000) as unknown as number[]);
	return s;
};
const unbin = (s: string): Uint8Array => {
	const b = new Uint8Array(s.length);
	for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
	return b;
};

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
	return errno || concat(parts);
}

async function readStdin(ctx: HostCommandContext): Promise<Uint8Array> {
	const parts: Uint8Array[] = [];
	for await (const c of ctx.stdin as unknown as AsyncIterable<Uint8Array>) parts.push(c);
	return concat(parts);
}

async function put(stream: WritableStream<Uint8Array | string>, data: Uint8Array | string): Promise<void> {
	const w = stream.getWriter();
	await w.write(data);
	w.releaseLock();
}

interface Inputs {
	/** The inputs as one string (a char a byte), each ending with a newline. */
	data: string;
	/** The last input had no newline at its end. */
	noNl: boolean;
	/** The raw bytes of the inputs, when asked for. */
	bytes?: Uint8Array;
	/** The inputs that could not be read. */
	bad: Array<[number, string]>;
}

/** The files, or stdin: `raw` keeps bytes as they are (no newline is added). */
async function readInputs(ctx: HostCommandContext, files: string[], raw = false): Promise<Inputs> {
	const parts: string[] = [], rawParts: Uint8Array[] = [];
	const bad: Array<[number, string]> = [];
	let noNl = false;
	for (const f of files.length ? files : ["-"]) {
		const b = f === "-" ? await readStdin(ctx) : await readGuestFile(ctx, f);
		if (typeof b === "number") {
			bad.push([b, f]);
			continue;
		}
		if (raw) {
			rawParts.push(b);
			continue;
		}
		const t = bin(b);
		noNl = t.length > 0 && !t.endsWith("\n");
		parts.push(noNl ? `${t}\n` : t);
	}
	return raw ? { data: "", noNl, bytes: concat(rawParts), bad } : { data: parts.join(""), noNl, bad };
}

const cantOpen = async (ctx: HostCommandContext, name: string, bad: Array<[number, string]>): Promise<void> => {
	for (const [errno, f] of bad) await put(ctx.stderr, `${name}: ${f}: ${ERRMSG[errno] ?? `error ${errno}`}\n`);
};

const lines = (s: string): string[] => {
	if (!s) return [];
	const l = s.split("\n");
	if (l[l.length - 1] === "") l.pop();
	return l;
};
const join = (l: string[]): string => (l.length ? `${l.join("\n")}\n` : "");

/** Arguments as options and operands: `flags` are single-letter options, `valued` take a value (`-w 5` or `-w5`). Undefined for any other. */
function parseArgs(args: readonly string[], flags: string, valued = ""): { on: Set<string>; val: Record<string, string[]>; rest: string[] } | undefined {
	const on = new Set<string>(), val: Record<string, string[]> = {}, rest: string[] = [];
	let dashes = false;
	for (let i = 0; i < args.length; i++) {
		const a = args[i]!;
		if (dashes || a === "-" || !a.startsWith("-")) rest.push(a);
		else if (a === "--") dashes = true;
		else if (a.startsWith("--")) return undefined;
		else {
			for (let j = 1; j < a.length; j++) {
				const c = a[j]!;
				if (flags.includes(c)) on.add(c);
				else if (valued.includes(c)) {
					const v = j + 1 < a.length ? a.slice(j + 1) : args[++i];
					if (v === undefined) return undefined;
					(val[c] ??= []).push(v);
					break;
				} else return undefined;
			}
		}
	}
	return { on, val, rest };
}

/** A tool over its text inputs: `parse` says what it does (undefined: the guest's tool), `run` makes the output. */
function textTool<P extends { files: string[] }>(name: string, parse: (args: readonly string[]) => P | undefined, run: (p: P, text: string, noNl: boolean) => string | Uint8Array, opts: { keepNl?: boolean } = {}): HostCommand {
	return async (ctx) => {
		const p = parse(ctx.args);
		if (!p) return runGuest(ctx, name);
		const inp = await readInputs(ctx, p.files);
		await cantOpen(ctx, name, inp.bad);
		let r = run(p, inp.data, inp.noNl);
		// What does not end its last line leaves it so (cat's way), where the tool does.
		if (opts.keepNl && inp.noNl && typeof r === "string" && r.endsWith("\n")) r = r.slice(0, -1);
		await put(ctx.stdout, typeof r === "string" ? unbin(r) : r);
		return inp.bad.length ? 1 : 0;
	};
}

// -- sort ------------------------------------------------------------------------
interface Key { f1: number; f2: number; n: boolean; r: boolean; b: boolean }

function parseKey(spec: string): Key | undefined {
	const m = /^(\d+)(?:,(\d+))?([nrb]*)$/.exec(spec);
	if (!m || +m[1]! < 1 || (m[2] !== undefined && +m[2] < 1)) return undefined;
	return { f1: +m[1]!, f2: m[2] === undefined ? 0 : +m[2], n: m[3]!.includes("n"), r: m[3]!.includes("r"), b: m[3]!.includes("b") };
}

const num = (s: string): number => {
	const m = /^[ \t\n\v\f\r]*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/.exec(s);
	return m ? Number(m[1]) : 0;
};

const sort: HostCommand = async (ctx) => {
	// -k and -t come as options with values: parseArgs does not know -k5,5n's letters, so read them first.
	const a = parseArgs(ctx.args, "rnub", "kt");
	if (!a) return runGuest(ctx, "sort");
	const keys: Key[] = [];
	for (const k of a.val.k ?? []) {
		const key = parseKey(k);
		if (!key) return runGuest(ctx, "sort");
		keys.push(key);
	}
	if ((a.val.t ?? []).length > 1 || (a.val.t?.[0] !== undefined && a.val.t[0].length !== 1)) return runGuest(ctx, "sort");
	const sep = a.val.t?.[0];
	if (sep && !keys.length) return runGuest(ctx, "sort");
	const opt = { r: a.on.has("r"), n: a.on.has("n"), u: a.on.has("u"), b: a.on.has("b") };
	const inp = await readInputs(ctx, a.rest);
	await cantOpen(ctx, "sort", inp.bad);
	if (inp.bad.length) return 2;
	let l = lines(inp.data);
	const field = (s: string, f: number, endOf: boolean, b: boolean): number => {
		// The index where field `f` (1-based) starts, or ends (endOf).
		if (sep !== undefined) {
			let idx = 0;
			for (let i = 1; i < f; i++) {
				const j = s.indexOf(sep, idx);
				if (j < 0) return endOf ? s.length : s.length;
				idx = j + 1;
			}
			if (!endOf) return idx;
			const j = s.indexOf(sep, idx);
			return j < 0 ? s.length : j;
		}
		let i = 0;
		for (let k = 1; k <= f; k++) {
			// A field: its leading blanks, then the rest up to the next blank.
			const start = i;
			while (i < s.length && (s[i] === " " || s[i] === "\t")) i++;
			const nb = i;
			while (i < s.length && s[i] !== " " && s[i] !== "\t") i++;
			if (k === f) return endOf ? i : b ? nb : start;
		}
		return s.length;
	};
	const extract = (s: string, k: Key): string => {
		const from = field(s, k.f1, false, k.b || opt.b);
		const to = k.f2 ? field(s, k.f2, true, false) : s.length;
		return s.slice(from, Math.max(from, to));
	};
	const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
	let cmp: (a: string, b: string) => number;
	if (keys.length) {
		const cache = new Map<string, string[]>();
		const ks = (s: string) => {
			let v = cache.get(s);
			if (!v) cache.set(s, (v = keys.map((k) => extract(s, k))));
			return v;
		};
		cmp = (x, y) => {
			const kx = ks(x), ky = ks(y);
			for (let i = 0; i < keys.length; i++) {
				const k = keys[i]!;
				let c = k.n || opt.n ? num(kx[i]!) - num(ky[i]!) : cmpStr(kx[i]!, ky[i]!);
				if (k.r) c = -c;
				if (c) return opt.r ? -c : c;
			}
			const c = cmpStr(x, y);
			return opt.r ? -c : c;
		};
	} else {
		const nums = opt.n ? new Map(l.map((s) => [s, num(s)] as const)) : undefined;
		cmp = (x, y) => {
			let c = nums ? nums.get(x)! - nums.get(y)! : 0;
			if (!c) c = cmpStr(x, y);
			return opt.r ? -c : c;
		};
	}
	l.sort(cmp);
	if (opt.u) {
		const same = keys.length || opt.n ? (x: string, y: string) => {
			if (keys.length) return keys.every((k) => (k.n || opt.n ? num(extract(x, k)) === num(extract(y, k)) : extract(x, k) === extract(y, k)));
			return num(x) === num(y);
		} : (x: string, y: string) => x === y;
		l = l.filter((s, i) => i === 0 || !same(s, l[i - 1]!));
	}
	await put(ctx.stdout, unbin(join(l)));
	return 0;
};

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
	const source: string[] = [];
	for (const p of patterns) {
		if (p.includes("\n") || p === "") return runGuest(ctx, "grep");
		const src = o.F ? p.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&") : toRegex(p, o.E);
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
			if (!o.s) await put(ctx.stderr, `grep: ${f}: ${ERRMSG[b] ?? `error ${b}`}\n`);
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
			if (o.q) return 0;
			if (o.l) break;
			if (!o.c) outLines.push(`${names ? `${name}:` : ""}${o.n ? `${i + 1}:` : ""}${ls[i]}`);
		}
		if (o.l) {
			if (count) outLines.push(name);
		} else if (o.c) outLines.push(`${names ? `${name}:` : ""}${count}`);
	}
	await put(ctx.stdout, unbin(join(outLines)));
	if (status === 2 && !(o.q && matched)) return 2;
	return matched ? 0 : 1;
};

// -- sed -------------------------------------------------------------------------
interface SedCmd {
	a1?: SedAddr; a2?: SedAddr;
	cmd: "s" | "p" | "d" | "q";
	re?: RegExp; rep?: string; g?: boolean; pf?: boolean; code?: number;
}
type SedAddr = { n: number } | { last: true } | { re: RegExp };

/** A sed script of what is done here, or undefined. */
function parseSed(script: string, ere: boolean): SedCmd[] | undefined {
	const cmds: SedCmd[] = [];
	let i = 0;
	const s = script;
	const skipWs = () => { while (i < s.length && (s[i] === " " || s[i] === "\t")) i++; };
	const addr = (): SedAddr | undefined | null => {
		if (/\d/.test(s[i] ?? "")) {
			const m = /^\d+/.exec(s.slice(i))!;
			i += m[0].length;
			return { n: +m[0] };
		}
		if (s[i] === "$") return (i++, { last: true });
		if (s[i] === "/") {
			let j = i + 1, pat = "";
			for (; j < s.length && s[j] !== "/"; j++) {
				if (s[j] === "\\") return null;
				pat += s[j];
			}
			if (j >= s.length) return null;
			const src = toRegex(pat, ere);
			if (src === undefined || pat === "") return null;
			i = j + 1;
			try { return { re: new RegExp(src) }; } catch { return null; }
		}
		return undefined;
	};
	while (true) {
		skipWs();
		while (s[i] === ";" || s[i] === "\n") (i++, skipWs());
		if (i >= s.length) break;
		const c: SedCmd = { cmd: "p" };
		const a1 = addr();
		if (a1 === null) return undefined;
		if (a1) {
			c.a1 = a1;
			if (s[i] === ",") {
				i++;
				const a2 = addr();
				if (!a2) return undefined;
				c.a2 = a2;
			}
		}
		skipWs();
		const ch = s[i++];
		if (ch === "p" || ch === "d") c.cmd = ch;
		else if (ch === "q") {
			c.cmd = "q";
			if (/^\d/.test(s.slice(i))) return undefined;
		} else if (ch === "s") {
			const d = s[i++];
			if (!d || /[A-Za-z0-9\\\n]/.test(d)) return undefined;
			let pat = "", rep = "", j = i;
			for (; j < s.length && s[j] !== d; j++) {
				if (s[j] === "\\") return undefined;
				pat += s[j];
			}
			if (j >= s.length) return undefined;
			j++;
			for (; j < s.length && s[j] !== d; j++) {
				if (s[j] === "\\") {
					if (s[j + 1] === "&") (rep += "\x00&"), j++;
					else return undefined;
				} else if (s[j] === "&") rep += "\x01";
				else if (s[j] === "\n") return undefined;
				else rep += s[j];
			}
			if (j >= s.length) return undefined;
			i = j + 1;
			const src = pat === "" ? undefined : toRegex(pat, ere);
			if (src === undefined) return undefined;
			c.cmd = "s";
			let re: RegExp;
			try { re = new RegExp(src, "g"); } catch { return undefined; }
			// A pattern that matches nothing at all differs between JS and POSIX in where it matches next.
			if (re.test("") || re.test("a") && new RegExp(src).exec("a")![0] === "") return undefined;
			c.re = re;
			c.rep = rep;
			for (; i < s.length && s[i] !== ";" && s[i] !== "\n" && s[i] !== "}"; i++) {
				if (s[i] === "g") c.g = true;
				else if (s[i] === "p") c.pf = true;
				else if (s[i] === " ") continue;
				else return undefined;
			}
		} else return undefined;
		skipWs();
		if (i < s.length && s[i] !== ";" && s[i] !== "\n") return undefined;
		cmds.push(c);
	}
	return cmds.length ? cmds : undefined;
}

const sed: HostCommand = async (ctx) => {
	const scripts: string[] = [];
	const files: string[] = [];
	let quiet = false, ere = false, ok = true, dashes = false;
	const a = ctx.args;
	for (let i = 0; i < a.length; i++) {
		const x = a[i]!;
		if (dashes || x === "-" || !x.startsWith("-")) {
			if (!dashes && !scripts.length && x !== "-") scripts.push(x);
			else files.push(x);
		} else if (x === "--") dashes = true;
		else if (x === "-n") quiet = true;
		else if (x === "-E" || x === "-r") ere = true;
		else if (x === "-e" && i + 1 < a.length) scripts.push(a[++i]!);
		else ok = false;
	}
	const cmds = ok && scripts.length ? parseSed(scripts.join("\n"), ere) : undefined;
	if (!cmds) return runGuest(ctx, "sed");
	const inp = await readInputs(ctx, files);
	await cantOpen(ctx, "sed", inp.bad);
	const ls = lines(inp.data);
	const outp: string[] = [];
	const active = new Map<SedCmd, boolean>(); // ranges that are open
	let code = 0, lastBare = false;
	lineLoop: for (let n = 1; n <= ls.length; n++) {
		let pat = ls[n - 1]!;
		const last = n === ls.length;
		const test = (ad: SedAddr) => ("n" in ad ? ad.n === n : "last" in ad ? last : ad.re.test(pat));
		for (const c of cmds) {
			let sel = true;
			if (c.a1) {
				if (!c.a2) sel = test(c.a1);
				else if (active.get(c)) {
					sel = true;
					if ("n" in c.a2 ? n >= c.a2.n : test(c.a2)) active.set(c, false);
				} else if (test(c.a1)) {
					sel = true;
					// A range whose end is a line number at or before the start is one line.
					if (!("n" in c.a2 && c.a2.n <= n)) active.set(c, true);
				} else sel = false;
			}
			if (!sel) continue;
			if (c.cmd === "d") continue lineLoop;
			if (c.cmd === "p") outp.push(pat);
			else if (c.cmd === "q") {
				if (!quiet) outp.push(pat);
				code = c.code ?? 0;
				break lineLoop;
			} else {
				let hit = false;
				const rep = c.rep!;
				const sub = (m: string) => {
					hit = true;
					let r = "";
					for (const ch of rep) r += ch === "\x01" ? m : ch === "\x00" ? "" : ch;
					return r.replace(/&/g, "&");
				};
				const fix = (m: string) => sub(m);
				c.re!.lastIndex = 0;
				if (c.g) pat = pat.replace(c.re!, fix);
				else {
					const r = new RegExp(c.re!.source, "");
					pat = pat.replace(r, fix);
				}
				if (hit && c.pf) outp.push(pat);
			}
		}
		if (!quiet) {
			outp.push(pat);
			if (last && inp.noNl) lastBare = true;
		}
	}
	let text = join(outp);
	// A last line that had no newline is printed as it came, when it is printed as it is.
	if (lastBare && text.endsWith("\n")) text = text.slice(0, -1);
	await put(ctx.stdout, unbin(text));
	return inp.bad.length ? 1 : code;
};

// -- small text tools -------------------------------------------------------------
const intArgs = (args: readonly string[]): number[] | undefined => (args.length >= 1 && args.length <= 3 && args.every((x) => /^-?\d{1,15}$/.test(x)) ? args.map(Number) : undefined);
const seq: HostCommand = async (ctx) => {
	const n = intArgs(ctx.args);
	if (!n) return runGuest(ctx, "seq");
	const [from, step, to] = n.length === 1 ? [1, 1, n[0]!] : n.length === 2 ? [n[0]!, 1, n[1]!] : [n[0]!, n[1]!, n[2]!];
	if (step === 0 || Math.abs(to - from) / Math.abs(step) > 5e7) return runGuest(ctx, "seq");
	const parts: string[] = [];
	let chunk: string[] = [];
	for (let v = from; step > 0 ? v <= to : v >= to; v += step) {
		chunk.push(String(v));
		if (chunk.length >= 50000) (parts.push(`${chunk.join("\n")}\n`), (chunk = []));
	}
	if (chunk.length) parts.push(`${chunk.join("\n")}\n`);
	for (const p of parts) await put(ctx.stdout, p);
	return 0;
};

/** The bytes of text, as UTF-8 characters when they are, as bytes when not. */
const utf8 = new TextDecoder("utf-8", { fatal: true });
const ascii = /^[\x00-\x7f]*$/;
const chars = (l: string): string[] => {
	if (ascii.test(l)) return l.split("");
	try {
		return [...utf8.decode(unbin(l))];
	} catch {
		return [...l];
	}
};
const tac: HostCommand = async (ctx) => {
	const p = parseArgs(ctx.args, "");
	if (!p) return runGuest(ctx, "tac");
	const bad: Array<[number, string]> = [];
	const parts: string[] = [];
	for (const f of p.rest.length ? p.rest : ["-"]) {
		const r = await readInputs(ctx, [f], true);
		bad.push(...r.bad);
		if (r.bad.length) continue;
		// Each file by itself, its records (lines with their newlines; the last may have none) the other way round.
		const t = bin(r.bytes!);
		const recs = t.match(/[^\n]*\n|[^\n]+$/g) ?? [];
		parts.push(recs.reverse().join(""));
	}
	await cantOpen(ctx, "tac", bad);
	await put(ctx.stdout, unbin(parts.join("")));
	return bad.length ? 1 : 0;
};
const rev = textTool("rev", (a) => { const p = parseArgs(a, ""); return p && { files: p.rest }; }, (_p, t) => {
	// UTF-8 characters whole; the bytes of text that is not UTF-8.
	const enc = new TextEncoder();
	return join(lines(t).map((l) => {
		if (ascii.test(l)) return l.split("").reverse().join("");
		try {
			return bin(enc.encode([...utf8.decode(unbin(l))].reverse().join("")));
		} catch {
			return [...l].reverse().join("");
		}
	}));
}, { keepNl: true });
const nl = textTool("nl", (a) => { const p = parseArgs(a, ""); return p && { files: p.rest }; }, (_p, t) => {
	let n = 0;
	return join(lines(t).map((l) => (l === "" ? "       " : `${String(++n).padStart(6)}\t${l}`)));
});
const fold = textTool("fold", (a) => {
	const p = parseArgs(a, "", "w");
	if (!p || (p.val.w?.length ?? 0) > 1) return undefined;
	if (p.val.w && !/^[1-9]\d*$/.test(p.val.w[0]!)) return undefined;
	return { files: p.rest, w: p.val.w ? Number(p.val.w[0]) : 80 };
}, (p, t) => {
	const enc = new TextEncoder();
	const outp: string[] = [];
	for (const l of lines(t)) {
		const cs = chars(l);
		const back = (s: string) => (cs.length === l.length ? s : bin(enc.encode(s)));
		let cur = "", col = 0;
		for (const ch of cs) {
			let nc: number;
			if (ch === "\t") nc = (col | 7) + 1;
			else if (ch === "\b") nc = Math.max(0, col - 1);
			else if (ch === "\r") nc = 0;
			else nc = col + 1;
			if (nc > p.w && cur !== "" && ch !== "\b" && ch !== "\r") {
				outp.push(back(cur));
				cur = "";
				col = 0;
				nc = ch === "\t" ? 8 : 1;
			}
			cur += ch;
			col = nc;
		}
		outp.push(back(cur));
	}
	return join(outp);
}, { keepNl: true });

/** A list of fields or characters ("1,3-5,7-"), as a test of a 1-based position. */
function parseList(s: string): (((i: number) => boolean) & { finite: number; open: boolean }) | undefined {
	const ranges: Array<[number, number]> = [];
	for (const part of s.split(",")) {
		const m = /^(\d*)-?(\d*)$/.exec(part);
		if (!m || !part || (!m[1] && !m[2])) return undefined;
		const dash = part.includes("-");
		const lo = m[1] ? +m[1] : 1;
		const hi = dash ? (m[2] ? +m[2] : Infinity) : lo;
		if (lo < 1 || hi < lo) return undefined;
		ranges.push([lo, hi]);
	}
	const test = (i: number) => ranges.some(([lo, hi]) => i >= lo && i <= hi);
	// Where a list stops asking: its last finite number, and whether a range runs open.
	return Object.assign(test, { finite: Math.max(0, ...ranges.map(([, hi]) => (hi === Infinity ? 0 : hi))), open: ranges.some(([, hi]) => hi === Infinity) });
}
const cut = textTool("cut", (a) => {
	const p = parseArgs(a, "s", "dfcb");
	if (!p) return undefined;
	const mode = (["f", "c", "b"] as const).filter((k) => p.val[k]);
	if (mode.length !== 1 || p.val[mode[0]!]!.length !== 1) return undefined;
	const list = parseList(p.val[mode[0]!]![0]!);
	const d = p.val.d?.[0] ?? "\t";
	if (!list || d.length !== 1 || (mode[0] !== "f" && (p.on.has("s") || p.val.d))) return undefined;
	return { files: p.rest, list, f: mode[0] === "f", d, s: p.on.has("s") };
}, (p, t) => join(lines(t).flatMap((l) => {
	if (!p.f) return [[...l].filter((_c, i) => p.list(i + 1)).join("")];
	if (!l.includes(p.d)) return p.s ? [] : [l];
	// Fields the line lacks, up to the last one asked for by number, are empty but keep their delimiter.
	const f = l.split(p.d);
	const n = Math.max(p.list.finite, p.list.open ? f.length : 0);
	const sel: string[] = [];
	for (let i = 1; i <= n; i++) if (p.list(i)) sel.push(f[i - 1] ?? "");
	return [sel.join(p.d)];
})), { keepNl: false });

const paste: HostCommand = async (ctx) => {
	const p = parseArgs(ctx.args, "s", "d");
	if (!p || (p.val.d?.length ?? 0) > 1 || p.rest.filter((f) => f === "-").length > 1 || (p.val.d?.[0] ?? "").includes("\\")) return runGuest(ctx, "paste");
	const delims = p.val.d?.[0] ?? "\t";
	if (!delims) return runGuest(ctx, "paste");
	const files = p.rest.length ? p.rest : ["-"];
	const cols: string[][] = [];
	const bad: Array<[number, string]> = [];
	for (const f of files) {
		const r = await readInputs(ctx, [f]);
		bad.push(...r.bad);
		cols.push(lines(r.data));
	}
	await cantOpen(ctx, "paste", bad);
	if (bad.length) return 1;
	const n0 = Math.max(0, ...cols.map((c) => c.length));
	const uneven = cols.some((c) => c.length !== n0);
	// Busybox leaves the newline off a last row that is short: only the guest's own does that without reading stdin.
	if (uneven && !files.includes("-")) return runGuest(ctx, "paste");
	const outp: string[] = [];
	if (p.on.has("s")) {
		for (const c of cols) {
			let s = "";
			c.forEach((l, i) => { s += (i ? delims[(i - 1) % delims.length]! : "") + l; });
			outp.push(s);
		}
	} else {
		const n = Math.max(0, ...cols.map((c) => c.length));
		for (let i = 0; i < n; i++) {
			let s = "";
			cols.forEach((c, k) => { s += (k ? delims[(k - 1) % delims.length]! : "") + (c[i] ?? ""); });
			outp.push(s);
		}
	}
	const text = join(outp);
	await put(ctx.stdout, unbin(uneven && !p.on.has("s") && cols[cols.length - 1]!.length < n0 ? text.slice(0, -1) : text));
	return 0;
};

const uniq = textTool("uniq", (a) => {
	const p = parseArgs(a, "cdu");
	return p && p.rest.length <= 1 ? { files: p.rest, c: p.on.has("c"), d: p.on.has("d"), u: p.on.has("u") } : undefined;
}, (p, t) => {
	const outp: string[] = [];
	const flush = (l: string, n: number) => {
		if (p.d && n < 2) return;
		if (p.u && n > 1) return;
		outp.push(p.c ? `${String(n).padStart(7)} ${l}` : l);
	};
	let cur: string | undefined, n = 0;
	for (const l of lines(t)) {
		if (l === cur) n++;
		else {
			if (cur !== undefined) flush(cur, n);
			cur = l;
			n = 1;
		}
	}
	if (cur !== undefined) flush(cur, n);
	return join(outp);
});

const comm: HostCommand = async (ctx) => {
	const p = parseArgs(ctx.args, "123");
	if (!p || p.rest.length !== 2 || p.rest.every((f) => f === "-")) return runGuest(ctx, "comm");
	const a = await readInputs(ctx, [p.rest[0]!]), b = await readInputs(ctx, [p.rest[1]!]);
	await cantOpen(ctx, "comm", [...a.bad, ...b.bad]);
	if (a.bad.length || b.bad.length) return 1;
	const x = lines(a.data), y = lines(b.data);
	const show = [!p.on.has("1"), !p.on.has("2"), !p.on.has("3")];
	const pre2 = show[0] ? "\t" : "", pre3 = (show[0] ? "\t" : "") + (show[1] ? "\t" : "");
	const outp: string[] = [];
	let i = 0, j = 0;
	while (i < x.length || j < y.length) {
		const c = i >= x.length ? 1 : j >= y.length ? -1 : x[i]! < y[j]! ? -1 : x[i]! > y[j]! ? 1 : 0;
		if (c < 0) (show[0] && outp.push(x[i]!), i++);
		else if (c > 0) (show[1] && outp.push(pre2 + y[j]!), j++);
		else (show[2] && outp.push(pre3 + x[i]!), i++, j++);
	}
	await put(ctx.stdout, unbin(join(outp)));
	return 0;
};

const tabsArg = (a: readonly string[]): { files: string[]; t: number; all: boolean } | undefined => {
	const p = parseArgs(a, "a", "t");
	if (!p || (p.val.t?.length ?? 0) > 1) return undefined;
	const t = p.val.t ? Number(p.val.t[0]) : 8;
	return /^\d*$/.test(p.val.t?.[0] ?? "1") && Number.isInteger(t) && t > 0 ? { files: p.rest, t, all: p.on.has("a") || !!p.val.t } : undefined;
};
const expand = textTool("expand", (a) => { const p = tabsArg(a); return p && !p.all ? p : undefined; }, (p, t) => join(lines(t).map((l) => {
	let s = "", col = 0;
	for (const ch of l) {
		if (ch === "\t") { const n = p.t - (col % p.t); s += " ".repeat(n); col += n; }
		else { s += ch; col = ch === "\b" ? Math.max(0, col - 1) : col + 1; }
	}
	return s;
})), { keepNl: true });
const unexpand = textTool("unexpand", (a) => {
	const p = parseArgs(a, "a", "t");
	if (!p || p.val.t) return undefined;
	return { files: p.rest, t: 8, all: p.on.has("a") };
}, (p, t) => join(lines(t).map((l) => {
	// Blanks that end at a tab stop become a tab (the leading ones only, without -a).
	let s = "", col = 0, i = 0;
	while (i < l.length) {
		if (l[i] === " " || l[i] === "\t") {
			let j = i, c = col;
			let out = "";
			let pend = 0;
			while (j < l.length && (l[j] === " " || l[j] === "\t")) {
				if (l[j] === "\t") { out += pend ? "\t" : "\t"; pend = 0; c = (Math.floor(c / p.t) + 1) * p.t; }
				else { pend++; c++; if (c % p.t === 0) { out += pend > 0 ? "\t" : ""; pend = 0; } }
				j++;
			}
			out += " ".repeat(pend);
			s += out;
			col = c;
			i = j;
			if (!p.all) { s += l.slice(i); break; }
		} else {
			s += l[i];
			col++;
			i++;
			if (!p.all) { s += l.slice(i); break; }
		}
	}
	return s;
})), { keepNl: true });

const shuf: HostCommand = async (ctx) => {
	const p = parseArgs(ctx.args, "", "n");
	if (!p || (p.val.n?.length ?? 0) > 1 || (p.val.n && !/^\d+$/.test(p.val.n[0]!))) return runGuest(ctx, "shuf");
	const inp = await readInputs(ctx, p.rest);
	await cantOpen(ctx, "shuf", inp.bad);
	const l = lines(inp.data);
	for (let i = l.length - 1; i > 0; i--) {
		const j = Math.floor(Math.random() * (i + 1));
		[l[i], l[j]] = [l[j]!, l[i]!];
	}
	await put(ctx.stdout, unbin(join(p.val.n ? l.slice(0, Number(p.val.n[0])) : l)));
	return inp.bad.length ? 1 : 0;
};

// -- dumps ----------------------------------------------------------------------
const hex = (n: number, w: number) => n.toString(16).padStart(w, "0");
const printable = (b: number) => (b >= 32 && b < 127 ? String.fromCharCode(b) : ".");

function hexdumpC(b: Uint8Array): string {
	const outp: string[] = [];
	let prev = "", star = false;
	for (let o = 0; o < b.length; o += 16) {
		const row = b.subarray(o, o + 16);
		const key = bin(row);
		if (row.length === 16 && key === prev) {
			if (!star) outp.push("*");
			star = true;
			continue;
		}
		star = false;
		prev = key;
		let h = "";
		for (let i = 0; i < 16; i++) h += `${i < row.length ? hex(row[i]!, 2) : "  "} ${i === 7 ? " " : ""}`;
		outp.push(`${hex(o, 8)}  ${h} |${Array.from(row, printable).join("")}|`);
	}
	if (b.length) outp.push(hex(b.length, 8));
	return join(outp);
}

function xxdDump(b: Uint8Array): string {
	const outp: string[] = [];
	for (let o = 0; o < b.length; o += 16) {
		const row = b.subarray(o, o + 16);
		let h = "";
		for (let i = 0; i < 16; i += 2) h += i < row.length ? `${hex(row[i]!, 2)}${i + 1 < row.length ? hex(row[i + 1]!, 2) : "  "} ` : "     ";
		outp.push(`${hex(o, 8)}: ${h} ${Array.from(row, printable).join("")}`);
	}
	return join(outp);
}

function xxdRevert(t: string): Uint8Array {
	const out: number[] = [];
	for (const l of lines(t)) {
		const m = /^\s*([0-9a-fA-F]+):\s?(.*)$/.exec(l);
		if (!m) continue;
		const off = parseInt(m[1]!, 16);
		const body = m[2]!.split("  ")[0]!.replace(/\s+/g, "");
		while (out.length < off) out.push(0);
		for (let i = 0; i + 1 < body.length + 1 && i < body.length; i += 2) {
			const v = parseInt(body.slice(i, i + 2), 16);
			if (Number.isNaN(v)) break;
			out[off + i / 2] = v;
		}
	}
	return Uint8Array.from(out);
}

const odChar = (c: number): string => (c === 0 ? "\\0" : c === 7 ? "\\a" : c === 8 ? "\\b" : c === 9 ? "\\t" : c === 10 ? "\\n" : c === 11 ? "\\v" : c === 12 ? "\\f" : c === 13 ? "\\r" : c >= 32 && c < 127 ? String.fromCharCode(c) : c.toString(8).padStart(3, "0"));
function od(b: Uint8Array, kind: "c" | "x" | "o"): string {
	const outp: string[] = [];
	const off = (o: number) => o.toString(8).padStart(7, "0");
	let prev = "", star = false;
	for (let o = 0; o < b.length; o += 16) {
		const row = b.subarray(o, o + 16);
		const key = bin(row);
		if (row.length === 16 && key === prev) {
			if (!star) outp.push("*");
			star = true;
			continue;
		}
		star = false;
		prev = key;
		let s = off(o);
		if (kind === "c") for (const c of row) s += odChar(c).padStart(4);
		else for (let i = 0; i < row.length; i += 2) {
			const v = row[i]! | ((row[i + 1] ?? 0) << 8);
			s += kind === "x" ? ` ${hex(v, 4)}` : ` ${v.toString(8).padStart(6, "0")}`;
		}
		outp.push(s);
	}
	outp.push(off(b.length));
	return join(outp);
}

const rawTool = (name: string, parse: (a: readonly string[]) => { files: string[]; run: (b: Uint8Array) => string | Uint8Array } | undefined): HostCommand => async (ctx) => {
	const p = parse(ctx.args);
	if (!p) return runGuest(ctx, name);
	const inp = await readInputs(ctx, p.files, true);
	await cantOpen(ctx, name, inp.bad);
	const r = p.run(inp.bytes!);
	await put(ctx.stdout, typeof r === "string" ? unbin(r) : r);
	return inp.bad.length ? 1 : 0;
};
const hexdump = rawTool("hexdump", (a) => { const p = parseArgs(a, "C"); return p && p.on.has("C") ? { files: p.rest, run: hexdumpC } : undefined; });
const hd = rawTool("hd", (a) => { const p = parseArgs(a, ""); return p ? { files: p.rest, run: hexdumpC } : undefined; });
const xxd: HostCommand = async (ctx) => {
	const p = parseArgs(ctx.args, "r");
	if (!p || p.rest.length > 1) return runGuest(ctx, "xxd");
	return rawTool("xxd", () => ({ files: p.rest, run: p.on.has("r") ? (b) => xxdRevert(bin(b)) : xxdDump }))(ctx);
};
const odTool = rawTool("od", (a) => {
	const p = parseArgs(a, "cxo");
	if (!p || p.on.size > 1) return undefined;
	return { files: p.rest, run: (b) => od(b, p.on.has("c") ? "c" : p.on.has("x") ? "x" : "o") };
});

// -- gzip --------------------------------------------------------------------------
async function through(data: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
	const w = stream.writable.getWriter();
	w.write(data as unknown as BufferSource).catch(() => {});
	w.close().catch(() => {});
	const parts: Uint8Array[] = [];
	const r = stream.readable.getReader();
	for (;;) {
		const { done, value } = await r.read();
		if (done) break;
		parts.push(value as Uint8Array);
	}
	return concat(parts);
}

/** A gzip stream's members (gzip -c a b makes two) one after another: the stream API reads one. */
async function gunzipAll(data: Uint8Array): Promise<Uint8Array> {
	try {
		return await through(data, new DecompressionStream("gzip"));
	} catch (e) {
		const out: Uint8Array[] = [];
		let start = 0;
		// A member ends where the next begins: the candidates are the places a header could be, and the one that makes a whole stream is it.
		for (let k = 1; k <= data.length; k++) {
			if (k < data.length && !(data[k] === 0x1f && data[k + 1] === 0x8b && data[k + 2] === 8)) continue;
			try {
				out.push(await through(data.subarray(start, k), new DecompressionStream("gzip")));
				start = k;
			} catch { /* not the end of a member */ }
		}
		if (start !== data.length || !out.length) throw e;
		return concat(out);
	}
}

const gzipTool = (name: "gzip" | "gunzip" | "zcat"): HostCommand => async (ctx) => {
	const p = parseArgs(ctx.args, name === "gzip" ? "cdf123456789k" : "cf");
	if (!p) return runGuest(ctx, name);
	const decompress = name !== "gzip" || p.on.has("d");
	const toStdout = name === "zcat" || p.on.has("c") || !p.rest.length;
	// Files in place, and several files into one stream (members that decompression here cannot read back), are the guest's.
	if (!toStdout || p.on.has("f") || p.on.has("k") || (!decompress && p.rest.length > 1)) return runGuest(ctx, name);
	const bad: Array<[number, string]> = [];
	let failed = false;
	for (const f of p.rest.length ? p.rest : ["-"]) {
		const r = await readInputs(ctx, [f], true);
		bad.push(...r.bad);
		if (r.bad.length) continue;
		try {
			await put(ctx.stdout, decompress ? await gunzipAll(r.bytes!) : await through(r.bytes!, new CompressionStream("gzip")));
		} catch {
			// Nothing was read from stdin: a file that is not what this can read is the guest's to say.
			if (f !== "-") return runGuest(ctx, name);
			await put(ctx.stderr, `${name}: ${name === "zcat" ? "no gzip/bzip2/xz magic" : "invalid magic"}\n`);
			failed = true;
		}
	}
	await cantOpen(ctx, name, bad);
	return bad.length || failed ? 1 : 0;
};

/** The commands of --fast-tools. */
export function fastTools(): Record<string, HostCommand> {
	return {
		sort, grep, sed, seq, tac, rev, nl, fold, cut, paste, uniq, comm, expand, unexpand, shuf,
		hexdump, hd, xxd, od: odTool, gzip: gzipTool("gzip"), gunzip: gzipTool("gunzip"), zcat: gzipTool("zcat"),
	};
}
