// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// What esm.ts made of a program's modules, kept for its next start: parsing
// and rewriting a bundled program takes seconds, reading one file does not.
// An entry holds while its source file has the stamp it had when read, which
// is checked when it is about to be loaded: together with the cached modules
// it imports by path, so that a graph takes one wait.
//
// Modules without a file of their own (the wrappers of builtins and of
// CommonJS files) and the rewritten import() calls of CommonJS code are kept
// by their whole source: with those too, a start parses nothing. The paths
// that resolving found are kept to be looked up together at the next start.

import { filePath } from "../esm.ts";
import type { ModuleFiles } from "../modfiles.ts";

export interface Import { specifier: string; type?: string; names: [local: string, imported: string, at: number][]; request: number }
export interface Request { specifier: string; attributes: [string, string][]; source: boolean }
/** A module's source rewritten: what esm.ts needs to make a module of it. */
export interface Rewritten {
	imports: Import[];
	indirect: [string, [specifier: string, imported: string, request: number, at: number]][];
	stars: [specifier: string, request: number][];
	/** What it asks for, each once. */
	requests: Request[];
	async: boolean;
	/** The names of its own exports. */
	exports: string[];
	/** The factory function's body, and how much of it is before the source. */
	body: string;
	lead: number;
}

const { URL } = globalThis; // the program gets another (globals.ts)

/** Sources up to this size are kept by their text. */
const SMALL = 256 * 1024;
/** What was looked up ahead is forgotten once the program has run this long without loading. */
const HINT_MS = 2000;
/** Less code than this is not worth a file. */
const WORTH = 1 << 20;
/** The cache is written once the program has loaded nothing for this long, and at exit. */
const QUIET_MS = 3000;

/** `version` names the rewriting: entries of another one are not used. `have` tells what the engine has loaded already. */
export function createCache(files: ModuleFiles, version: string, have: (url: string) => boolean) {
	const entries = new Map<string, [stamp: string, Rewritten]>();
	/** Entries whose files were looked at during the load going on. */
	const checked = new Set<string>();
	/** Stamps taken before the sources were read. */
	const stamps = new Map<string, string | undefined>();
	/** Results by their source: of the last run, and those used in this one. */
	let before = new Map<string, unknown>();
	const used = new Map<string, unknown>();
	let loaded = false, dirty = false, written = false, hinted = false;
	let cancel: (() => void) | undefined;

	function load(): void {
		loaded = true;
		files.atExit(save);
		const text = files.read();
		if (!text) return;
		try {
			let at = text.indexOf("\n") + 1;
			const head = JSON.parse(text.slice(0, at)) as { version: string; paths: string[]; memos: [string, unknown][]; modules: [url: string, stamp: string, Omit<Rewritten, "body">, length: number][] };
			// A file cut short or changed does not add up: it is not used.
			if (head.version !== version || head.modules.reduce((n, m) => n + m[3], at) !== text.length) return;
			for (const [url, stamp, module, length] of head.modules) {
				entries.set(url, [stamp, { ...module, body: text.slice(at, at + length) }]);
				at += length;
			}
			before = new Map(head.memos);
			files.warm(head.paths);
			hinted = true;
		} catch {
			entries.clear();
		}
	}

	/** Drop what no longer holds of an entry and the cached ones it imports by path. */
	function check(url: string): void {
		const graph = new Set([url]);
		for (const u of graph) {
			const m = entries.get(u)![1];
			for (const s of [...m.imports.map((i) => i.specifier), ...m.indirect.map(([, [s]]) => s), ...m.stars.map(([s]) => s)]) {
				if (!/^\.{0,2}\//.test(s)) continue;
				const to = new URL(s, u).href;
				if (entries.has(to) && !checked.has(to) && !have(to)) graph.add(to);
			}
		}
		const urls = [...graph];
		const now = files.stamps(urls.map(filePath));
		urls.forEach((u, i) => {
			checked.add(u);
			if (now[i] !== entries.get(u)![0] || !files.isModule(filePath(u))) entries.delete(u);
		});
	}

	function save(): void {
		cancel?.();
		cancel = undefined;
		if (!dirty) return;
		dirty = false;
		written = true;
		const all = [...entries];
		if (all.reduce((n, [, [, m]]) => n + m.body.length, 0) < WORTH) return;
		const modules = all.map(([url, [stamp, { body, ...module }]]) => [url, stamp, module, body.length]);
		// The modules' own files are looked at anyway.
		const own = new Set([...entries.keys()].map(filePath));
		const paths = files.looked().filter((p) => !own.has(p));
		files.write(`${JSON.stringify({ version, paths, memos: [...used], modules })}\n${all.map(([, [, m]]) => m.body).join("")}`);
	}

	return {
		get(url: string): Rewritten | undefined {
			if (!loaded) load();
			if (entries.has(url) && !checked.has(url)) check(url);
			return entries.get(url)?.[1];
		},
		/** Fetch, with one wait, the sources about to be needed. */
		prefetch(urls: string[]): void {
			if (!loaded) load();
			// An entry's file is not read, unless it turns out to be stale (get).
			const wanted = [...new Set(urls)].filter((u) => !entries.has(u) && !stamps.has(u));
			if (!wanted.length) return;
			const found = files.look(wanted.map(filePath));
			wanted.forEach((u, i) => stamps.set(u, found[i]));
		},
		/** Whether a module's source is its file's own, so that the file's stamp stands for it. */
		cacheable: (url: string): boolean => !!stamps.get(url) && files.isModule(filePath(url)),
		put(url: string, module: Rewritten): void {
			const stamp = stamps.get(url);
			if (!stamp) return;
			entries.set(url, [stamp, module]);
			dirty = true;
		},
		/** `make()` for this source, or what it gave last time. */
		memo<T>(source: string, make: () => T): T {
			if (!loaded) load();
			if (source.length > SMALL) return make();
			let made = (used.get(source) ?? before.get(source)) as T | undefined;
			if (made === undefined) {
				made = make();
				dirty = true;
			}
			used.set(source, made);
			return made;
		},
		/** A graph is loaded: write what is new once the program is quiet; later additions wait for the exit. */
		settle(): void {
			files.drop();
			checked.clear();
			stamps.clear();
			if (hinted) {
				hinted = false;
				files.later(HINT_MS, () => files.forget());
			}
			if (!dirty || written) return;
			cancel?.();
			cancel = files.later(QUIET_MS, save);
		},
	};
}
