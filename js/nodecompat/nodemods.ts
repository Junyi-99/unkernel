// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Built-in modules that are Node's own lib/ as it is, on the guest: the
// platform gives the sources of the Node it runs (nodelib.ts), and here they
// are compiled once more, so that what they require is the guest's: a public
// module is the program's own (fs, net, child_process, ...), an internal one
// is compiled here too if a spec says so, or else the platform's. Each file in
// modules/ describes one such module or a few that belong together.

import type { NodeLib } from "./nodelib.ts";
import type { Permission } from "./permission.ts";
import type { Svc } from "./svc.ts";

export interface ModuleDeps {
	lib: NodeLib;
	/** A public built-in module as the program sees it. */
	builtin(name: string): any;
	/** The program's process. */
	process: any;
	cwd(): string;
	/** An option of Node's, as the program was started with it (options.ts). */
	option(name: string): any;
	/** internalBinding("options") with those of the program: internal/options, compiled here, answers from it. */
	optionsBinding(): unknown;
	/** Load the modules of --require. */
	preload(): void;
	/** Run code as -e does. */
	evalString(code: string, print: boolean): void;
	/** Keep the program running (+1), or no longer (-1). */
	hold(d: number): void;
	/** The guest's process and socket service; throws where the guest has none. */
	svc(): Svc;
	/** internalBinding("permission"), in a program started with --permission. */
	permission: Permission | undefined;
	/** internalBinding("trace_events") for the program (traceevents.ts). */
	traceBinding(internalBinding: (name: string) => any): unknown;
	/** internalBinding("worker") for the program, over the platform's (workers.ts). */
	workerBinding(native: unknown): unknown;
}

export interface ModuleSpec {
	/** The public modules this gives, without "node:". */
	names: readonly string[];
	/** The option of Node's without which there are none of them (runtime.ts leaves this out then). */
	option?: string;
	/** The ids of lib/ compiled here: `names`, and internal ones that reach what is the guest's or keep state of a program. */
	compiled: RegExp;
	/** Needs native bindings only Node has: not for the browser, where the module refuses when used. */
	native?: true;
	/** Modules to give instead of the platform's or the guest's, to what is compiled here. `before`: what one of an earlier spec gives. */
	replaced?(d: ModuleDeps, require: (id: string) => any, internalBinding: (name: string) => any): Record<string, (before?: any) => unknown>;
	/** What the modules compiled here get for a public one that the program has not loaded (all of it would cost them more than they ask of it). */
	unloaded?: Record<string, unknown>;
	/** internalBinding(name) for what is compiled here; undefined: the platform's. */
	binding?(name: string, d: ModuleDeps, require: (id: string) => any, internalBinding: (name: string) => any): unknown;
	/** What Node does with internal modules compiled here before the program starts, by id. */
	started?: Record<string, (exports: any, d: ModuleDeps) => void>;
}

/** Built-in modules there are only as node:NAME. */
export const SCHEME_ONLY = new Set(["test", "test/reporters", "sqlite", "sea"]);

export function createNodeModules(d: ModuleDeps, specs: readonly ModuleSpec[]) {
	const names = new Set(specs.flatMap((s) => s.names));
	const cache = new Map<string, { exports: any }>();
	const own = new Map<string, unknown>();
	const replaced = new Map<string, () => unknown>();
	const unloaded = new Map(specs.flatMap((s) => Object.entries(s.unloaded ?? {})));
	const bindings = new Map<string, unknown>();

	const internalBinding = (name: string): any => {
		if (!bindings.has(name)) {
			let b: unknown;
			for (const s of specs) if ((b = s.binding?.(name, d, load, internalBinding)) !== undefined) break;
			bindings.set(name, b ?? (name === "options" ? d.optionsBinding() : d.lib.internalBinding(name)));
		}
		return bindings.get(name);
	};
	const isCompiled = (id: string) => id === "internal/options" || specs.some((s) => s.compiled.test(id));
	const load = (id: string): any => (!cache.has(id) && unloaded.get(id)) || require(id);
	function require(id: string): any {
		id = id.replace(/^node:/, "");
		const r = replaced.get(id);
		if (r) {
			if (!own.has(id)) own.set(id, r());
			return own.get(id);
		}
		if (!isCompiled(id)) return (id.startsWith("internal/") ? undefined : d.builtin(id)) ?? d.lib.require(id);
		let m = cache.get(id);
		if (m) return m.exports;
		m = { exports: {} };
		cache.set(id, m);
		try {
			const fn = d.lib.compile(d.lib.source(id), ["exports", "require", "module", "process", "internalBinding", "primordials"], `node:${id}`);
			fn(m.exports, load, m, d.process, internalBinding, d.lib.primordials);
			for (const s of specs) s.started?.[id]?.(m.exports, d);
		} catch (e) {
			cache.delete(id);
			throw e;
		}
		return m.exports;
	}
	for (const s of specs) for (const [id, make] of Object.entries(s.replaced?.(d, load, internalBinding) ?? {})) {
		const before = replaced.get(id);
		replaced.set(id, () => make(before?.()));
	}

	return { names, load: require, internalBinding, get: (name: string): any => (names.has(name) ? require(name) : undefined) };
}
