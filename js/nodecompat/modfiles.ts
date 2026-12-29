// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// What a platform's own ESM engine (web/esm.ts) asks of the guest's files
// besides the hooks: looking at many of them with one wait, and one file per
// program to keep what the engine made of its modules.
//
// What is kept is run as code, so it is read and written only in a directory
// of this user's that no other can write to.

import { Args, decodeStat, OP } from "./protocol.ts";
import type { Answer } from "./guestfs.ts";
import type { Resolver } from "./resolve.ts";

export interface ModuleFiles {
	/** Looks at files: a stamp that changes with each, undefined for what is not a file. Their text is held for the loader. */
	look(files: string[]): (string | undefined)[];
	/** The same stamps of files that were at their real paths, without reading them. */
	stamps(files: string[]): (string | undefined)[];
	/** The paths resolving has found so far; and the looking up of such a list ahead of resolving, until forget(). */
	looked(): string[];
	warm(paths: string[]): void;
	forget(): void;
	/** Whether a file is an ES module by its name and package, whatever it contains. */
	isModule(file: string): boolean;
	/** The text of a file, not kept: for the line an error is from. */
	source(file: string): string | undefined;
	/** Forget the text held and not taken. */
	drop(): void;
	/** The program's cache file, undefined if there is none to trust. */
	read(): string | undefined;
	write(text: string): void;
	/** Run once after `ms` without keeping the program running; returns the cancel. */
	later(ms: number, fn: () => void): () => void;
	atExit(fn: () => void): void;
}

export interface ModuleFilesDeps {
	path: typeof import("node:path").posix;
	bridge: { many(requests: [number, Uint8Array][]): Answer[] };
	resolver: Resolver;
	fs: any;
	env: Record<string, string | undefined>;
	uid: number;
	main(): string | undefined;
	later: ModuleFiles["later"];
	atExit: ModuleFiles["atExit"];
}

/** Files looked at with one wait. */
const BATCH = 256;
/** Programs whose cache is kept, the last written ones. */
const KEEP = 4;

export function createModuleFiles(d: ModuleFilesDeps): ModuleFiles & { take(file: string): string | undefined } {
	const held = new Map<string, string>();
	// As readFileSync(f, "utf8"): a byte order mark stays.
	const text = new TextDecoder("utf-8", { ignoreBOM: true });

	const dir = (): string | undefined => (d.env.HOME && d.env.KW_NODE_CACHE !== "0" ? d.path.join(d.env.HOME, ".cache/unkernel/esm") : undefined);
	const own = (p: string, directory: boolean): boolean => {
		const s = d.fs.lstatSync(p);
		return (directory ? s.isDirectory() : s.isFile()) && s.uid === d.uid && !(s.mode & 0o022);
	};
	/** FNV-1a of the program's path names its file. */
	const name = (): string | undefined => {
		// The path it was started with: a program may change process.argv.
		main ??= d.main();
		if (!main) return undefined;
		let h = 0x811c9dc5;
		for (let i = 0; i < main.length; i++) h = Math.imul(h ^ main.charCodeAt(i), 0x01000193);
		return (h >>> 0).toString(16).padStart(8, "0");
	};

	let main: string | undefined;
	/** `per` requests for each of the paths, in batches. */
	function ask(paths: string[], per: (path: string) => [number, Uint8Array][], answer: (path: string, answers: Answer[]) => void): void {
		for (let i = 0; i < paths.length; i += BATCH) {
			const part = paths.slice(i, i + BATCH);
			const requests = part.map(per);
			const answers = d.bridge.many(requests.flat());
			let at = 0;
			part.forEach((p, j) => answer(p, answers.slice(at, (at += requests[j]!.length))));
		}
	}
	const statOf = (p: string, follow: boolean): [number, Uint8Array] => [OP.STAT, new Args().str(p).u8(follow ? 1 : 0).done()];
	const realOf = (p: string): [number, Uint8Array] => [OP.REALPATH, new Args().str(p).done()];
	const decoded = (a: Answer) => (a.errno ? undefined : decodeStat(a.data));
	const typeOf = (mode: number) => mode & 0o170000;
	const stampOf = (a: Answer): string | undefined => {
		const s = decoded(a);
		return s && typeOf(s.mode) === 0o100000 ? `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}` : undefined;
	};

	return {
		look(files) {
			const out: (string | undefined)[] = [];
			ask(files, (f) => [statOf(f, true), realOf(f), [OP.READFILE, new Args().str(f).done()]], (file, [stat, real, content]) => {
				const stamp = real!.errno ? undefined : stampOf(stat!);
				out.push(stamp);
				if (!stamp) return;
				const to = text.decode(real!.data.slice());
				d.resolver.prime(file, to);
				if (!content!.errno) held.set(to, text.decode(content!.data.slice()));
			});
			return out;
		},
		stamps(files) {
			const out: (string | undefined)[] = [];
			// Not following a link at the end: a path that has become one is another file's now.
			ask(files, (f) => [statOf(f, false)], (file, [stat]) => {
				const stamp = stampOf(stat!);
				out.push(stamp);
				if (stamp) d.resolver.prime(file, file);
			});
			return out;
		},
		looked: () => d.resolver.looked(),
		warm(paths) {
			ask(paths, (p) => [statOf(p, true), realOf(p)], (p, [stat, real]) => {
				const s = decoded(stat!);
				if (!s || real!.errno) return;
				const kind = typeOf(s.mode) === 0o040000 ? "dir" : typeOf(s.mode) === 0o100000 ? "file" : undefined;
				if (kind) d.resolver.hint(p, kind, text.decode(real!.data.slice()));
			});
		},
		forget: () => d.resolver.forget(),
		take(file) {
			const t = held.get(file);
			held.delete(file);
			return t;
		},
		isModule: (file) => file.endsWith(".mjs") || (file.endsWith(".js") && d.resolver.typeOf(file) === "module"),
		source(file) {
			try {
				return text.decode(new Uint8Array(d.fs.readFileSync(file) as Uint8Array));
			} catch {
				return undefined;
			}
		},
		drop: () => held.clear(),
		read() {
			const at = dir(), file = name();
			if (!at || !file) return undefined;
			try {
				const path = d.path.join(at, file);
				// The platform's decoder: faster than Buffer's on tens of megabytes.
				return own(at, true) && own(path, false) ? text.decode(new Uint8Array(d.fs.readFileSync(path) as Uint8Array)) : undefined;
			} catch {
				return undefined;
			}
		},
		write(content) {
			const at = dir(), file = name();
			if (!at || !file) return;
			const path = d.path.join(at, file), temp = `${path}.${Math.random().toString(36).slice(2)}`;
			try {
				d.fs.mkdirSync(at, { recursive: true, mode: 0o700 });
				if (!own(at, true)) return;
				d.fs.writeFileSync(temp, content, { mode: 0o600, flag: "wx" });
				d.fs.renameSync(temp, path);
				const kept = (d.fs.readdirSync(at) as string[])
					.map((n): [string, number] => [d.path.join(at, n), d.fs.statSync(d.path.join(at, n)).mtimeMs])
					.sort((a, b) => b[1] - a[1]);
				for (const [old] of kept.slice(KEEP)) d.fs.unlinkSync(old);
			} catch {
				// A full or read-only disk: the program runs as it would without a cache.
				try {
					d.fs.unlinkSync(temp);
				} catch { /* never made */ }
			}
		},
		later: d.later,
		atExit: d.atExit,
	};
}
