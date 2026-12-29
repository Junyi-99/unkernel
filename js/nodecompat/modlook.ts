// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The files Node's module loaders look at (nodeloader.ts), with few waits.
// Node looks at one path after another, which costs it nothing; here each is
// a wait for the guest. So when a path is asked for that is not known, those
// the loaders will ask for next are looked up with it: the other extensions,
// the package.json files above, the text of the file itself.
//
// What was seen holds for as long as it cannot have changed: until the
// program writes to the file system or talks to a process, and not beyond
// the turn (the program runs without a break until then).
//
// It runs in the middle of programs that may have changed Array.prototype and
// the like, which Node's loaders do not mind: no for-of, spreading or
// destructuring of arrays here.

import { Args, decodeStat, ERRNO, OP } from "./protocol.ts";
import type { Answer } from "./guestfs.ts";

export interface LookDeps {
	path: typeof import("node:path").posix;
	/** The requests as they are, not those seen by before(). */
	sync(op: number, args: Uint8Array): Answer;
	many(requests: [number, Uint8Array][]): Answer[];
	/** Run once the program's code that runs now has ended. */
	afterTurn(fn: () => void): void;
}

/** Of a path: its kind only, a file's contents too, or its real path as well. */
type Want = "kind" | "text" | "file";
interface Seen {
	/** 0: a file (whatever is no directory), 1: a directory, below 0: an errno. */
	kind: number;
	bytes?: Uint8Array;
	real?: string;
}

/** Requests that change nothing. */
const READS = new Set<number>([OP.STAT, OP.FSTAT, OP.CLOSE, OP.READ, OP.READDIR, OP.READLINK, OP.REALPATH, OP.ACCESS, OP.READFILE, OP.STATFS]);
/** Files whose names say that they are modules: worth reading along with looking. */
const MODULE = /\.([cm]?[jt]s|json|wasm)$/;
const NM = "/node_modules";

export type Look = ReturnType<typeof createLook>;

export function createLook(d: LookDeps) {
	const { path } = d;
	const seen = new Map<string, Seen>();
	/** What require() was asked for last, when that is a package's name. */
	let request: string | undefined;
	const dec = new TextDecoder();

	const forget = (): void => {
		seen.clear();
	};
	const kindOf = (a: Answer): number => (a.errno ? -a.errno : (decodeStat(a.data).mode & 0o170000) === 0o040000 ? 1 : 0);
	const statOf = (p: string): [number, Uint8Array] => [OP.STAT, new Args().str(p).u8(1).done()];

	/** Look at these at once, those not known yet. */
	function ask(wants: Map<string, Want>): void {
		const requests: [number, Uint8Array][] = [];
		wants.forEach((want, p) => {
			if (known(p) !== undefined) wants.delete(p);
			else if (want === "kind") requests.push(statOf(p));
			else {
				const arg = new Args().str(p).done();
				requests.push([OP.READFILE, arg]);
				if (want === "file") requests.push([OP.REALPATH, arg]);
			}
		});
		if (!requests.length) return;
		if (!seen.size) d.afterTurn(forget);
		const answers = requests.length > 1 ? d.many(requests) : [d.sync(requests[0]![0], requests[0]![1])];
		let at = 0;
		wants.forEach((want, p) => {
			const a = answers[at++]!, real = want === "file" ? answers[at++]! : undefined;
			if (want === "kind") seen.set(p, { kind: kindOf(a) });
			else if (!a.errno) seen.set(p, { kind: 0, bytes: a.data, real: real && !real.errno ? dec.decode(real.data) : undefined });
			else {
				// Reading tells what it is, but for a file that cannot be read.
				const code = ERRNO[a.errno]?.[0];
				seen.set(p, { kind: code === "ENOENT" || code === "ENOTDIR" ? -a.errno : code === "EISDIR" ? 1 : kindOf(d.sync(OP.STAT, statOf(p)[1])) });
			}
		});
	}

	/** The kind of a path, if it can be told without asking. */
	function known(p: string): number | undefined {
		const s = seen.get(p);
		if (s) return s.kind;
		// Nothing is in a directory that is not there.
		const up = seen.get(path.dirname(p));
		return up && up.kind < 0 ? up.kind : undefined;
	}

	/** The package.json files of a directory and those above it, up to the first there is: Node looks for the nearest. */
	function scopes(dir: string, to: Map<string, Want>): void {
		for (let at = dir; at !== "/" && !at.endsWith(NM); at = path.dirname(at)) {
			const p = at + "/package.json", k = packages.has(p) ? 0 : known(p);
			if (k === 0) return;
			if (k === undefined) to.set(p, "text");
		}
	}
	/** A package's directory and package.json, from a node_modules directory outwards. */
	function outwards(dir: string, name: string, to: Map<string, Want>): void {
		let found = 0;
		for (let at = dir.slice(0, -NM.length); ; at = path.dirname(at)) {
			if (!at.endsWith(NM)) {
				const nm = at === "/" ? NM : at + NM, k = known(nm);
				if (k === undefined) to.set(nm, "kind");
				else if (k === 1) {
					if (known(`${nm}/${name}`) === undefined) to.set(`${nm}/${name}`, "kind");
					if (!packages.has(`${nm}/${name}/package.json`)) to.set(`${nm}/${name}/package.json`, "text");
					// The nearest most often has it; one more in case it has not.
					if (++found === 2) return;
				}
			}
			if (at === "/" || at === "") return;
		}
	}
	/** A file that is about to be asked for by its name, which may lack the extension. */
	function file(p: string, to: Map<string, Want>): void {
		if (MODULE.test(p)) to.set(p, "file");
		else to.set(p, "kind").set(`${p}.js`, "file");
		scopes(path.dirname(p), to);
	}

	/** What the loaders will ask for next when they ask for p. */
	function ahead(p: string): Map<string, Want> {
		const to = new Map<string, Want>();
		const nm = p.lastIndexOf(`${NM}/`);
		const name = nm < 0 ? undefined : /^((?:@[^/]+\/)?[^/]+)(\/package\.json)?$/.exec(p.slice(nm + NM.length + 1))?.[1];
		if (p.endsWith(NM)) {
			to.set(p, "kind");
			if (request) outwards(p, request, to);
			return to;
		}
		const ext = path.extname(p), stem = p.slice(0, -ext.length);
		if (name && !(ext && known(stem) !== undefined)) {
			to.set(p, p.endsWith("/package.json") ? "text" : "kind");
			outwards(p.slice(0, nm + NM.length), name, to);
			// A file there, without a package.
			if (known(`${p.slice(0, nm + NM.length)}/${name}`)! < 0) to.set(`${p}.js`, "kind").set(`${p}.json`, "kind").set(`${p}.node`, "kind");
			return to;
		}
		if (p.endsWith("/package.json")) {
			scopes(path.dirname(p), to);
			return to.set(p, "text");
		}
		if ((ext === ".js" || ext === ".json" || ext === ".node") && known(stem) !== undefined && known(stem) !== 0) {
			to.set(`${stem}.js`, "kind").set(`${stem}.json`, "kind").set(`${stem}.node`, "kind");
			if (known(stem) === 1) {
				// A directory seldom has a file of its name next to it: what it has inside.
				const main = packages.get(`${stem}/package.json`)?.main;
				if (typeof main === "string" && main) file(path.resolve(stem, main), to);
				else {
					if (!packages.has(`${stem}/package.json`)) to.set(`${stem}/package.json`, "text");
					to.set(`${stem}/index.js`, "file");
				}
			}
			return to;
		}
		file(p, to);
		return to;
	}
	function look(p: string): Seen | undefined {
		if (known(p) === undefined) ask(ahead(p));
		return seen.get(p);
	}

	// -- package.json ---------------------------------------------------------------
	/** Those there are, for good, as in Node. */
	const packages = new Map<string, Package>();

	return {
		/** internalModuleStat() of the fs binding. */
		stat(p: string): number {
			p = path.resolve(p);
			look(p);
			return known(p)!;
		},
		/** What require() is about to look for. */
		wants(id: string): void {
			request = /^(?:@[^/]+\/)?[^./#@][^/]*/.exec(id)?.[0];
		},
		/** The real path of a file that is there; undefined: ask in the usual way, for the error. */
		real(p: string): string | undefined {
			const s = seen.get(p);
			if (s?.real !== undefined) return s.real;
			const a = d.sync(OP.REALPATH, new Args().str(p).done());
			if (a.errno) return undefined;
			const real = dec.decode(a.data);
			if (s) s.real = real;
			return real;
		},
		/** The contents of a file, once for each time it was looked at; undefined: as above. */
		read(p: string): Uint8Array | undefined {
			const s = seen.get(p);
			if (s?.bytes) {
				const { bytes } = s;
				s.bytes = undefined;
				return bytes;
			}
			const a = d.sync(OP.READFILE, new Args().str(p).done());
			return a.errno ? undefined : a.data;
		},
		/** Its first bytes, which leaves it to be read. */
		head(p: string): Uint8Array {
			let s = look(p);
			if (s && !s.bytes && s.kind === 0) seen.set(p, (s = { ...s, bytes: d.sync(OP.READFILE, new Args().str(p).done()).data }));
			return s?.bytes?.subarray(0, 4) ?? new Uint8Array(0);
		},
		/** Look at several files that will be asked for in this order. */
		files(all: string[]): void {
			const to = new Map<string, Want>();
			for (let i = 0; i < all.length; i++) to.set(all[i]!, MODULE.test(all[i]!) ? "file" : "kind");
			ask(to);
		},
		/** A package.json; undefined: there is none. */
		package(p: string, invalid: (why: string) => Error): Package | undefined {
			p = path.resolve(p);
			let pkg = packages.get(p);
			if (pkg) return pkg;
			if (known(p) === undefined) ask(ahead(p));
			const s = seen.get(p);
			if (!s || s.kind !== 0) return undefined;
			const a: Answer = s.bytes ? { errno: 0, data: s.bytes } : d.sync(OP.READFILE, new Args().str(p).done());
			if (a.errno) throw invalid("Cannot read");
			let all: any;
			try {
				all = JSON.parse(dec.decode(a.data));
			} catch { /* below */ }
			if (!all || typeof all !== "object" || Array.isArray(all)) throw invalid("Invalid");
			// Only what the file has: the program may have put something on Object.prototype.
			const own = (k: string) => (Object.hasOwn(all, k) ? all[k] : undefined);
			pkg = { __proto__: null, name: own("name"), type: own("type"), main: own("main"), exports: own("exports"), imports: own("imports") } as Package;
			const ok = (v: unknown) => v === undefined || typeof v === "string";
			if (!ok(pkg.name) || !ok(pkg.type)) throw invalid("Invalid");
			packages.set(p, pkg);
			return pkg;
		},
		/** The program is about to make this request itself. */
		before(op: number, args: Uint8Array): void {
			if (!seen.size) return;
			if (!READS.has(op) && !(op === OP.OPEN && reads(args))) return forget();
			// It looks for something that was not there: someone else may be making it.
			if (op === OP.STAT || op === OP.ACCESS || op === OP.READFILE || op === OP.OPEN) {
				const n = new DataView(args.buffer, args.byteOffset).getUint32(0, true);
				const p = dec.decode(args.subarray(4, 4 + n));
				if ((known(p) ?? 0) < 0) forget();
			}
		},
		forget,
	};
	/** Whether OPEN's flags are those of reading only. */
	function reads(args: Uint8Array): boolean {
		const v = new DataView(args.buffer, args.byteOffset);
		return (v.getInt32(4 + v.getUint32(0, true), true) & 0o1103) === 0;
	}
}

export interface Package {
	name?: string;
	type?: string;
	main?: unknown;
	exports?: unknown;
	imports?: unknown;
}
