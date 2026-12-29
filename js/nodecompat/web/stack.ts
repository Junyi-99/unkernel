// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Error.prepareStackTrace as Node has it (lib/internal/errors), which V8
// calls in a browser too. The calls it is given are those that Node's V8
// would tell of: without this bundle's own, and with the code of files and
// scripts, which eval() has compiled here, as if it had not.

const shifts = new Map<string, number>();
/** How far the first line of what is compiled under a name is from its source's: what is written before it. */
export function shifted(name: string, by: number): void {
	if (by) shifts.set(name, by);
	else shifts.delete(name);
}
export const shiftOf = (name: string): number => shifts.get(name) ?? 0;

const own = (name: unknown): boolean => typeof name === "string" && /^(?:https?|blob):/.test(name);
const { getOwnPropertyNames, defineProperty } = Object;

/** A CallSite that says other things about where it is. */
class Site {
	#raw: any;
	constructor(raw: any) {
		this.#raw = raw;
	}
	getFunctionName(): string | null {
		const name = this.#raw.getFunctionName();
		return name === "eval" ? null : name;
	}
	getColumnNumber(): number | null {
		const column = this.#raw.getColumnNumber();
		return this.#raw.getLineNumber() === 1 && column !== null ? Math.max(1, column - shiftOf(this.#raw.getScriptNameOrSourceURL())) : column;
	}
	getFileName(): string | undefined {
		return this.#raw.getFileName() ?? this.#raw.getScriptNameOrSourceURL();
	}
	isEval(): boolean {
		return false;
	}
	getEvalOrigin(): undefined {
		return undefined;
	}
	toString(): string {
		const text: string = this.#raw.toString();
		const place = `${this.getFileName()}:${this.getLineNumber()}:${this.getColumnNumber()}`;
		const m = /^(async )?(new )?(.*?) \(.*\)$/s.exec(text);
		if (!m) return `${text.startsWith("async ") ? "async " : ""}${place}`;
		// (By number: the program may have changed how arrays are taken apart.)
		const waits = m[1] ?? "", makes = m[2] ?? "", name = m[3]!;
		// (A script's own code has no name; a file's is a function that has none.)
		if (name === "eval" || name === "Proxy.eval") return `${waits}${place}`;
		return `${waits}${makes}${(place.startsWith("node:") ? name.replace(/^(?!Object\.)[$\w]+\.eval$/, "ModuleWrap.<anonymous>") : name.replace(/^Proxy\./, "")).replace(/\beval$/, "<anonymous>")} (${place})`;
	}
	[name: string]: any;
	static of(raw: any): any {
		const p = Object.getPrototypeOf(raw);
		// The rest is the engine's.
		if (!("getLineNumber" in Site.prototype)) for (const name of getOwnPropertyNames(p)) if (name !== "constructor" && !(name in Site.prototype))
			defineProperty(Site.prototype, name, { value(this: Site, ...a: unknown[]) { return Reflect.apply(this.#raw[name], this.#raw, a); }, writable: true, configurable: true });
		return new Site(raw);
	}
}

/** A script's code, a function that it calls as one of its global object, and one of lib/ that a ModuleWrap calls, whose class has another name in a bundle. */
const NAMED = /^(?:async )?(?:new )?(?:Proxy\.|eval \((?!eval at )|[$\w]+\.eval \(node:)/;

/** The calls that the program knows of. */
export function calls(trace: any[]): any[] {
	const out: any[] = [];
	const names = trace.map((s) => s.getScriptNameOrSourceURL());
	for (let i = 0; i < trace.length; i++) {
		if (own(names[i])) continue;
		const site = trace[i], name = names[i];
		// What the engine has between this bundle and what it calls.
		if (!name) {
			let next = i + 1;
			while (next < trace.length && !names[next]) next++;
			if (own(names[next])) continue;
			out.push(site);
		} else out.push(/^eval at /.test(site.getEvalOrigin() ?? "") && site.getFileName() == null && !/\(eval at /.test(site.toString()) || shifts.has(name) || NAMED.test(site.toString()) ? Site.of(site) : site);
	}
	return out;
}

/** `errors`: lib/internal/errors. */
export function installStackTrace(errors: { prepareStackTraceCallback(global: object, e: unknown, trace: any[]): unknown; ErrorPrepareStackTrace(e: unknown, trace: any[]): unknown }): void {
	const { prepareStackTraceCallback, ErrorPrepareStackTrace } = errors;
	/** The program's own. */
	let given: ((error: unknown, trace: any[]) => unknown) | undefined;
	let inside = 0;
	// The engine calls this, whatever the program has set, as Node's V8 calls PrepareStackTraceCallback(). The program can call it too, as what was there before.
	const own = function prepareStackTrace(error: unknown, trace: any[]): unknown {
		const user = given;
		if (inside > 1 || (inside && !user)) return ErrorPrepareStackTrace(error, calls(trace));
		inside++;
		try {
			return prepareStackTraceCallback({ Error: { prepareStackTrace: user && ((...a: unknown[]) => {
				inside++;
				try {
					return Reflect.apply(user, Error, a);
				} finally {
					inside--;
				}
			}) } }, error, calls(trace));
		} finally {
			inside--;
		}
	};
	defineProperty(Error, "prepareStackTrace", {
		get: () => own,
		set(f: unknown) {
			given = typeof f === "function" && f !== own ? f as typeof given : undefined;
		},
		enumerable: false, configurable: true,
	});
}
