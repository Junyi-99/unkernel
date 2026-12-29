// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// internalBinding('contextify') where the engine makes no contexts: the
// scripts of node:vm (and so of the REPL), and the functions that CommonJS
// files are compiled to. As src/node_contextify.cc has it, for lib/vm.js.
//
// A context is an object that stands for the global one, and its scripts run
// inside `with (it)`: they find its names, and none of the program's own.
// This is no isolation, less than node:vm's own, which is none either: the
// built-in objects (Array, Object.prototype) are the program's, and a
// function that is called without an object has the program's global as
// `this`, except where it is called as it is written.

import { compileFunction, INTRINSICS } from "./engine.ts";
import type { Interrupts } from "../runtime.ts";
import { shifted } from "./stack.ts";
import { analyze, arrow, engineMessage, importsRewritten, lengthAt, mayImport, rewrite, typeofs, type Parse, type Script } from "./rewrite.ts";

const { eval: evaluate, Function: EngineFunction, Proxy: EngineProxy, Reflect, performance: clock, WebAssembly: EngineWasm } = globalThis; // the program gets others
const real: any = globalThis;
const { defineProperty, getOwnPropertyDescriptor, hasOwn } = Object;

interface Cell { get(): unknown; set(v: unknown): void; run: Run }
export interface Context {
	/** What `this` and globalThis are. */
	global: any;
	sandbox: any;
	/** The let, const and class of its scripts. */
	lexical: Map<string, Cell>;
	/** The program's own. */
	main: boolean;
	strings: boolean;
	id: symbol;
	/** The names of its scripts' `var`, which cannot be deleted. */
	declared: Set<PropertyKey>;
}
/** One run of a script. */
interface Run { read?(name: string): any; state: number }

/** V8's own console, which only an inspector hears. */
const silent = () => {};
const CONSOLE = "debug error info log warn dir dirxml table trace group groupCollapsed groupEnd clear count countReset assert profile profileEnd time timeLog timeEnd timeStamp context".split(" ");

/** The program's own time limits that are running. */
export class Limit {
	over = false;
	readonly end: number;
	constructor(ms: number) {
		this.end = clock.now() + ms;
	}
}
const limits: Limit[] = [];
/** SIGINT, as far as scripts are to be stopped by one. */
let interrupts: Interrupts | undefined;
export const watchInterrupts = (i: Interrupts): void => void (interrupts = i);
const INTERRUPTED = {};
/** Of a script with a limit, at each turn of its loops: nothing else can stop one. */
export const tick = (): void => {
	if (interrupts?.came()) throw INTERRUPTED;
	if (!limits.length) return;
	const now = clock.now();
	for (const l of limits) if (now >= l.end) {
		l.over = true;
		throw l;
	}
};
export function limited<T>(ms: number, run: () => T, error: (ms: number) => Error): T {
	const limit = new Limit(ms);
	limits.push(limit);
	try {
		return run();
	} catch (e) {
		if (e === limit) throw error(ms);
		throw e;
	} finally {
		limits.splice(limits.indexOf(limit), 1);
		// (Caught by the script itself.)
		if (limit.over && clock.now() < limit.end) limit.over = false;
	}
}

/** Run it so that a SIGINT stops it. */
export function interruptible<T>(run: () => T, error: () => Error): T {
	if (!interrupts) return run();
	interrupts.start();
	let result: T | undefined, thrown: { e: unknown } | undefined;
	try {
		result = run();
	} catch (e) {
		thrown = { e };
	}
	// (One that comes at the very end, too.)
	if (interrupts.stop()) throw error();
	if (thrown) throw thrown.e;
	return result!;
}

/** How errors name a script, as far as the engine takes a name. */
export const sourceURL = (name: string): string => (/^[^\s"']*$/.test(name) ? name : name.startsWith("/") ? `file://${encodeURI(name)}` : name.replace(/[\s"']/g, encodeURIComponent));

/** The sources of the scripts that ran last, for the line an error is from. */
const SOURCES = 200;
const sources = new Map<string, { text: string; line: number; column: number }>();
export const sourceOf = (name: string): string | undefined => sources.get(name)?.text;
/** `line` and `column`: what was put before it so that errors count from there. */
export function keepSource(name: string, text: string, line = 0, column = 0): void {
	sources.delete(name);
	sources.set(name, { text, line, column });
	if (sources.size > SOURCES) sources.delete(sources.keys().next().value!);
}

/** The first place in a file or script that an error's stack names. */
export function placeOf(e: any): { name: string; line: number; column: number } | undefined {
	let stack = "";
	try {
		stack = `${e?.stack ?? ""}`;
	} catch { /* of the program's prepareStackTrace() */ }
	const m = /^ {4}at (?:.* \()?((?!node:|https?:|blob:|<anonymous>).+?):(\d+):(\d+)\)?$/m.exec(stack);
	return m ? { name: m[1]!, line: Number(m[2]), column: Number(m[3]) - 1 } : undefined;
}

/** Do something with regular expressions that RegExp.$1 to $9 do not show: the REPL has set them for the script. */
const NINE = [1, 2, 3, 4, 5, 6, 7, 8, 9] as const, GROUPS = new RegExp(`^${NINE.map(() => "([^]*?)").join("\\0\\0")}$`), { exec } = RegExp.prototype;
function quietly<T>(make: () => T): T {
	const were = NINE.map((i) => (RegExp as any)[`$${i}`]).join("\0\0");
	const made = make();
	Reflect.apply(exec, GROUPS, [were]);
	return made;
}

/** The value of a comment such as sourceMappingURL. */
export function magic(text: string, name: string, parse?: Parse): string | undefined {
	const at = text.lastIndexOf(`${name}=`);
	if (at < 0) return undefined;
	// It may be in a template.
	if (parse && text.includes("`", at)) {
		const comments: { end: number }[] = [];
		const options = { ecmaVersion: "latest", onComment: comments, allowReturnOutsideFunction: true };
		for (const sourceType of ["script", "module"]) try {
			parse(text, { ...options, sourceType });
			if (!comments.some((c: any) => c.start < at && at < c.end)) return undefined;
			break;
		} catch { /* the other */ }
	}
	return /^\/\/[#@][ \t]$/.test(text.slice(at - 4, at)) ? /^[^\s'"]*(?=[ \t]*(?:[\n\r]|$))/.exec(text.slice(at + name.length + 1))?.[0] || undefined : undefined;
}

export interface ScriptDeps {
	parse: Parse;
	require(id: string): any;
	privateSymbols: Record<string, symbol>;
	symbols: Record<string, symbol>;
	/** What an unchanged source was made to, the last time. */
	memo<T>(key: string, make: () => T): T;
	/** A warning of the process, told at once. */
	warn(text: string): void;
	/** Of code with a source map, the line that it was made from (lib/internal/source_map/prepare_stack_trace). */
	mapped(name: string, line: number, column: number): string | undefined;
}

const RUN = evaluate("(function(__kw_g,__kw_s,__kw_c,__kw_h,__kw_import,__kw_this,__kw_tick,__kw_begin){__kw_h.read=(__kw_n)=>eval(__kw_n);with(__kw_g)with(__kw_s)return eval(__kw_c)})") as Function;

export function createScripts(d: ScriptDeps) {
	const { contextify_context_private_symbol: kContext, host_defined_option_symbol: kId, arrow_message_private_symbol: kArrow, decorated_private_symbol: kDecorated } = d.privateSymbols as { contextify_context_private_symbol: symbol; host_defined_option_symbol: symbol; arrow_message_private_symbol: symbol; decorated_private_symbol: symbol };
	const intrinsics = new Map(INTRINSICS.filter((n) => n in real && n !== "globalThis").map((n) => [n, getOwnPropertyDescriptor(real, n)!]));
	const codes = () => d.require("internal/errors").codes;
	const setPrivate = (o: any, key: symbol, value: unknown): void => {
		if (key in o) o[key] = value;
		else defineProperty(o, key, { value, writable: true, configurable: true, enumerable: false });
	};
	const main: Context = { global: real, sandbox: real, lexical: new Map(), main: true, strings: true, declared: new Set(), id: d.symbols.vm_dynamic_import_no_callback! };

	// -- import() ---------------------------------------------------------------------
	let importCallback: ((id: symbol, specifier: string, phase: number, attributes: object, referrer: string) => Promise<unknown>) | undefined;
	/** What import() is in code compiled with this id. */
	function importer(id: symbol, referrer: string) {
		const start = (phase: number) => (specifier: unknown, options?: any): Promise<unknown> => new Promise((resolve) => {
			const name = `${specifier as string}`, attributes = Object.create(null);
			if (options !== undefined) {
				if (options === null || typeof options !== "object") throw new TypeError("The second argument of import() must be an object");
				const given = options.with;
				if (given !== undefined) {
					if (given === null || typeof given !== "object") throw new TypeError("The 'with' option must be an object");
					for (const k of Object.keys(given)) {
						if (typeof given[k] !== "string") throw new TypeError("Import attribute value must be a string");
						attributes[k] = given[k];
					}
				}
			}
			resolve(importCallback!(id, name, phase, Object.freeze(attributes), referrer));
		});
		const evaluation: any = start(2);
		evaluation.source = start(1);
		/** For the code of an eval() by its own name. */
		evaluation.code = (code: unknown) => (typeof code === "string" && mayImport(code) ? importsRewritten(code, d.parse, true) : code);
		return evaluation;
	}

	// -- errors -----------------------------------------------------------------------
	/** As DecorateErrorStack(): the line that an error is from goes above its stack. */
	function decorate(e: any, above?: string): void {
		if (!d.require("internal/util").isError(e) || e[kDecorated]) return;
		above ??= e[kArrow] as string | undefined ?? at(e);
		if (above === undefined) return;
		try {
			if (typeof e.stack !== "string") return;
			e.stack = `${above}\n${e.stack}`;
		} catch { /* frozen, or the program's prepareStackTrace() throws */ }
		setPrivate(e, kDecorated, true);
	}
	function at(e: unknown): string | undefined {
		const place = placeOf(e);
		if (!place) return undefined;
		const above = d.mapped(place.name, place.line, place.column);
		if (above) return above;
		const source = sources.get(place.name);
		if (!source) return undefined;
		const { text } = source, offset = place.line === source.line + 1 ? source.column : 0;
		const line = text.split("\n", place.line)[place.line - 1]?.slice(offset), column = place.column - offset;
		if (line === undefined) return undefined;
		// What V8 marks of a throw is its first letter.
		const before = /\bthrow\s+(?:new\s+)?$/.exec(line.slice(0, column));
		return arrow(place.name, line, 1, before ? before.index : column, before ? 1 : /^(?:new\s+)?[$\w]+(?:\.[$\w]+)*/.exec(line.slice(column))?.[0].length, place.line);
	}
	/** The engine does not say where a syntax error is; acorn, which is asked here, does. */
	function syntaxError(e: unknown, text: string, name: string, options: object): unknown {
		if (!(e instanceof SyntaxError)) return e;
		let found: any;
		try {
			d.parse(text.startsWith("#!") ? `//${text.slice(2)}` : text, { ecmaVersion: "latest", sourceType: "script", ...options });
		} catch (error) {
			found = error;
		}
		if (found?.loc) {
			const above = arrow(name, text, found.loc.line, found.loc.column, lengthAt(text, found.pos));
			setPrivate(e, kArrow, above);
			decorate(e, above);
		}
		return e;
	}
	/** Whether the engine takes it for a function's body: nothing of it is run. */
	const check = (text: string, params: string[] = []): void => void new EngineFunction(...params, text.startsWith("#!") ? `//${text}` : text);

	// -- contexts ---------------------------------------------------------------------
	const contextOf = (o: any): Context | undefined => o?.[kContext] as Context | undefined;

	function builtins(context: Context, wasm: boolean): PropertyDescriptorMap {
		const all: PropertyDescriptorMap = Object.fromEntries(intrinsics);
		const put = (name: string, value: unknown): void => void (all[name] = { value, writable: true, enumerable: false, configurable: true });
		const denied = (): never => { throw new EvalError("Code generation from strings disallowed for this context"); };
		// eval() by another name, which has the global scope. (By its own it is the engine's, see scope().)
		put("eval", { eval: (code: unknown) => (typeof code !== "string" ? code : context.strings ? run(context, prepare(code, context), code, "<anonymous>", context.id) : denied()) }.eval);
		put("Function", new EngineProxy(EngineFunction, {
			apply: (_, _this, args) => made(args), construct: (_, args) => made(args),
		}));
		const made = (args: unknown[]): Function => {
			if (!context.strings) denied();
			const params = args.slice(0, -1).map(String), body = args.length ? `${args.at(-1) as string}` : "";
			check(body, params);
			return compileIn(context, [], params, `\n${body}`, "", context.id, "anonymous");
		};
		// (It has no `constructor` by which to tell that it is the same.)
		put("Proxy", new EngineProxy(intrinsics.get("Proxy")!.value, {}));
		put("console", Object.fromEntries(CONSOLE.map((name) => [name, silent])));
		if (!wasm) {
			const refuse = (name: string) => () => { throw new EngineWasm.CompileError(`WebAssembly.${name}: Wasm code generation disallowed by embedder`); };
			const own = Object.create(Object.prototype, Object.getOwnPropertyDescriptors(EngineWasm));
			for (const [name, value] of [["Module", function Module() { refuse("Module()")(); }], ["compile", async () => refuse("compile()")()], ["instantiate", async () => refuse("instantiate()")()]] as const) defineProperty(own, name, { value });
			put("WebAssembly", own);
		}
		return all;
	}

	/** The object that is the global one in a context whose names are a program's object's: contextify's interceptors. */
	function globalOf(sandbox: any, inner: any, declared: Set<PropertyKey>): object {
		const has = (n: PropertyKey) => Reflect.has(sandbox, n);
		const readOnly = (o: object, n: PropertyKey): boolean => {
			for (let p: object | null = o; p; p = Reflect.getPrototypeOf(p)) {
				const own = Reflect.getOwnPropertyDescriptor(p, n);
				if (own) return own.writable === false;
			}
			return false;
		};
		const proxy: any = new EngineProxy(inner, {
			has: (_, n) => (typeof n === "string" && n.startsWith("__kw_") ? false : has(n) || Reflect.has(inner, n)),
			get(_, n) {
				if (!has(n)) return Reflect.get(inner, n);
				const v = Reflect.get(sandbox, n);
				return v === sandbox ? proxy : v;
			},
			set(_, n, value) {
				if (readOnly(inner, n) || readOnly(sandbox, n)) return false;
				if (typeof n === "symbol" && !has(n) && !Reflect.has(inner, n)) return Reflect.set(inner, n, value);
				Reflect.set(sandbox, n, value);
				return true;
			},
			deleteProperty: (_, n) => !declared.has(n) && Reflect.deleteProperty(sandbox, n) && Reflect.deleteProperty(inner, n),
			ownKeys: () => [...new Set([...Reflect.ownKeys(sandbox).filter((k) => k !== kContext && k !== kId), ...Reflect.ownKeys(inner)])],
			getOwnPropertyDescriptor(_, n) {
				const own = Reflect.getOwnPropertyDescriptor(sandbox, n);
				if (!own) return Reflect.getOwnPropertyDescriptor(inner, n);
				// The engine wants to see it on the object behind, too.
				if (!own.configurable) Reflect.defineProperty(inner, n, own);
				return own;
			},
			defineProperty(_, n, wanted) {
				const own = Reflect.getOwnPropertyDescriptor(inner, n);
				if (own && own.writable === false && !own.configurable && !hasOwn(sandbox, n)) return false;
				if (!Reflect.defineProperty(sandbox, n, wanted)) throw new TypeError(`Cannot redefine property: ${String(n)}`);
				if (wanted.configurable === false) Reflect.defineProperty(inner, n, Reflect.getOwnPropertyDescriptor(sandbox, n)!);
				return true;
			},
			preventExtensions: () => false,
		});
		return proxy;
	}

	let contexts = 0;
	function makeContext(sandbox: any, _name: string, _origin: string | undefined, strings: boolean, wasm: boolean, _ownQueue: boolean, id: symbol): unknown {
		const context: Context = { global: undefined, sandbox: undefined, lexical: new Map(), main: false, strings, id, declared: new Set() };
		contexts++;
		const inner = Object.create(Object.create(Object.prototype), builtins(context, wasm));
		if (typeof sandbox === "symbol") context.global = context.sandbox = inner;
		else {
			context.sandbox = sandbox;
			context.global = globalOf(sandbox, inner, context.declared);
			let name: unknown;
			try {
				name = d.require("internal/util").getConstructorOf(sandbox)?.name;
			} catch { /* a proxy's own */ }
			if (typeof name === "string" && name && name !== "Object") defineProperty(inner, Symbol.toStringTag, { value: name, configurable: true, writable: true });
		}
		defineProperty(inner, "globalThis", { value: context.global, writable: true, enumerable: false, configurable: true });
		setPrivate(context.sandbox, kContext, context);
		setPrivate(context.sandbox, kId, id);
		return context.sandbox;
	}

	// -- running ----------------------------------------------------------------------
	/** What a script's names are looked up in first: the scripts' own let and const, and names that nobody has. */
	function scope(context: Context, o: { run: Run; strict: boolean; typeofs: Set<string>; inner: string[]; evals: boolean; begin(): void }): object {
		const { global, lexical } = context, { run } = o;
		const inner = new Set(o.inner);
		return new EngineProxy(Object.create(null), {
			has(_, n) {
				if (typeof n !== "string") return false;
				if (run.state === 0) {
					if (n === "eval") return true;
					run.state = 1;
				}
				if (n.startsWith("__kw_") || inner.has(n)) return false;
				if (run.state === 1) o.begin();
				if (lexical.has(n)) return true;
				if (context.main) return false;
				return !(n in global) || (n === "eval" && o.evals) || (o.strict && fixed(global, n));
			},
			get(_, n) {
				if (typeof n !== "string") return undefined;
				if (run.state === 0) return evaluate;
				const cell = lexical.get(n);
				if (cell) return look(cell, n, run);
				if (n === "eval" && n in global) return context.strings && global.eval?.name === "eval" ? evaluate : global.eval;
				if (n in global) return global[n];
				if (o.typeofs.has(n)) return undefined;
				// A function that eval() has declared.
				if (o.evals && !(n in real)) try {
					return run.read!(n);
				} catch { /* there is none */ }
				throw new ReferenceError(`${n} is not defined`);
			},
			set(_, n, value) {
				const cell = lexical.get(n as string);
				if (cell) cell.set(value);
				else if (n in global && o.strict) throw new TypeError(`Cannot assign to read only property '${String(n)}' of object '#<Object>'`);
				// (A function is taken for the declaration of one, as C++ does.)
				else if (o.strict && typeof value !== "function") throw new ReferenceError(`${String(n)} is not defined`);
				else Reflect.set(global, n, value);
				return true;
			},
			deleteProperty: (_, n) => !lexical.has(n as string),
		});
	}
	/** Whether a name of a context's is one that cannot be assigned to. */
	const fixed = (global: any, n: string): boolean => {
		const own = getOwnPropertyDescriptor(global, n);
		return !!own && own.writable === false;
	};
	function look(cell: Cell, name: string, run: Run): unknown {
		try {
			return cell.get();
		} catch (e) {
			// Another script stopped before it.
			throw cell.run === run ? e : new ReferenceError(`${name} is not defined`);
		}
	}

	const parsed = new Map<string, Script | undefined>();
	/** What a script is, by its text; undefined: acorn does not know what it is. */
	function prepare(text: string, context: Context): Script | undefined {
		const key = `${context.main ? "" : "c"}\n${text}`;
		if (parsed.has(key)) return parsed.get(key);
		let made: Script | undefined;
		// (Nothing in it that is not the same in eval().)
		if (context.main && !/\b(let|const|class|import|function|using|delete)\b|use strict/.test(text)) made = { code: text, timed: () => analyze(text, d.parse, false).timed(), strict: false, vars: [], functions: [], inner: [], lexical: [], typeofs: new Set(), imports: false, evals: false };
		else {
			try {
				made = analyze(text, d.parse, !context.main);
			} catch (e: any) {
				if (!e?.loc) throw e;
			}
		}
		if (parsed.size > 100) parsed.clear();
		if (text.length < 1 << 20) parsed.set(key, made);
		return made;
	}

	const declared = (name: string): never => { throw new SyntaxError(`Identifier '${name}' has already been declared`); };
	const NOTHING = { vars: [], functions: [], inner: [], lexical: [], typeofs: new Set<string>(), strict: false, imports: false, evals: true };

	/** Run a script in a context. `text`: as it was given. */
	function run(context: Context, script: Script | undefined, text: string, name: string, id: symbol, timed = false, keep = false): unknown {
		const s = script ?? { ...NOTHING, code: text, timed: () => text };
		const { global, lexical } = context;
		for (const n of s.lexical) if (keep && (lexical.has(n) || (getOwnPropertyDescriptor(global, n)?.configurable === false))) declared(n);
		for (const n of [...s.vars, ...s.functions]) if (lexical.has(n)) declared(n);
		for (const n of s.vars) if (!hasOwn(context.sandbox, n) && !hasOwn(global, n)) {
			Reflect.defineProperty(context.sandbox, n, { value: undefined, writable: true, enumerable: true, configurable: !context.main });
			context.declared.add(n);
		}
		const code = quietly(() => `${timed ? s.timed() : s.code}\n//# sourceURL=${sourceURL(name)}`);
		if (context.main && !timed && !s.imports && !(s.strict && s.functions.length) && !(keep && s.lexical.length) && !lexical.size) return evaluate(code);
		const now: Run = { state: 0 };
		const add = (cells: Record<string, [() => unknown, (v: unknown) => void]>): void => {
			for (const [n, [get, set]] of Object.entries(cells)) {
				if (s.functions.includes(n)) Reflect.set(global, n, get());
				else if (keep) lexical.set(n, { get, set, run: now });
			}
		};
		// The functions of a script are there before it runs. With the first thing that it asks for they are taken from where eval() has put them.
		const begin = (): void => {
			now.state = 2;
			if (s.strict) return;
			for (const n of s.functions) Reflect.set(global, n, now.read!(n));
			if (keep && s.lexical.length) add(now.read!("__kw_lexical")());
		};
		const names = scope(context, { run: now, strict: s.strict, typeofs: s.typeofs, inner: s.inner, evals: s.evals, begin });
		try {
			return RUN.call(global, global, names, code, now, importer(id, name), (o: unknown) => (o === real || o === undefined ? global : o), tick, add);
		} finally {
			if (now.state === 1) begin();
			for (const n of s.inner) {
				const f = now.read!(`typeof ${n}==="function"?${n}:undefined`);
				if (f) Reflect.set(global, n, f);
			}
		}
	}

	/** A function compiled in a context, inside `extensions`. */
	function compileIn(context: Context, extensions: object[], params: string[], text: string, name: string, id: symbol, called = ""): Function {
		const lines = magic(text, "sourceURL") ? "" : `\n//# sourceURL=${sourceURL(name)}`;
		const own = context.main && !context.lexical.size ? "" : "with(__kw_g)with(__kw_s)";
		const before = `(function(__kw_g,__kw_s,__kw_import,__kw_e){${own}${extensions.map((_, i) => `with(__kw_e[${i}])`).join("")}return function ${called}(${params.join(",")}){`;
		if (name) shifted(sourceURL(name), before.length);
		const makes = evaluate(`${before}${text}\n}})${name || lines === "" ? lines : ""}`);
		const now: Run = { state: 2 };
		const names = own && scope(context, { run: now, strict: false, typeofs: typeofs(text), inner: ["eval"], evals: false, begin() {} });
		return makes(context.global, names, importer(id, name), extensions);
	}

	// -- what C++ has -----------------------------------------------------------------
	/** Compiled code is not to be had: what stands for it only tells whether it is of the same source. */
	const MAGIC = 0x6b77;
	function cachedData(text: string): Uint8Array {
		let h = 0x811c9dc5;
		for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
		const data = d.require("buffer").Buffer.alloc(64 + Math.min(text.length, 4096));
		data.writeUInt32LE(MAGIC, 0);
		data.writeUInt32LE(h >>> 0, 4);
		data.writeUInt32LE(text.length, 8);
		return data;
	}
	const accepted = (data: ArrayBufferView, text: string): boolean => {
		const own = cachedData(text), given = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
		return own.length === given.length && own.every((b, i) => b === given[i]);
	};
	function cacheResult(target: any, text: string, given: ArrayBufferView | undefined, produce: boolean): void {
		if (given) target.cachedDataRejected = !accepted(given, text);
		if (produce) {
			target.cachedData = cachedData(text);
			target.cachedDataProduced = true;
		}
	}
	/** Lines and columns before the first, so that errors count from there. */
	const offset = (text: string, line: number, column: number): string => "\n".repeat(Math.max(0, Math.min(line, 1e5))) + " ".repeat(Math.max(0, Math.min(column, 1e5))) + text;

	const timeout = (ms: number): Error => Object.assign(new Error(`Script execution timed out after ${ms}ms`), { code: "ERR_SCRIPT_EXECUTION_TIMEOUT" });

	const interrupted = (): Error => new (codes().ERR_SCRIPT_EXECUTION_INTERRUPTED)();

	class ContextifyScript {
		#text: string;
		#name: string;
		#id: symbol;
		declare sourceMapURL: string | undefined;
		declare sourceURL: string | undefined;
		constructor(code: string, filename: string, line = 0, column = 0, cached?: ArrayBufferView, produce = false, parsing?: object, id: symbol = Symbol(filename)) {
			const text = this.#text = offset(code.startsWith("#!") ? `//${code.slice(2)}` : code, line, column);
			this.#name = magic(text, "sourceURL") ?? filename;
			this.#id = id;
			const context = parsing ? contextOf(parsing)! : main, known = prepare(text, context);
			try {
				if (known) check(known.imports ? known.code : text);
				else {
					check(text);
					// What is right in a function and not in a script.
					try {
						d.parse(text, { ecmaVersion: "latest", sourceType: "script" });
					} catch (e: any) {
						if (/outside|return|new\.target|super|import|export/.test(e.message)) throw new SyntaxError(engineMessage(text, e));
					}
				}
			} catch (e) {
				throw syntaxError(e, text, filename, {});
			}
			keepSource(sourceURL(this.#name), text, line, column);
			setPrivate(this, kId, id);
			cacheResult(this, text, cached, produce);
			this.sourceURL = magic(text, "sourceURL");
			this.sourceMapURL = magic(text, "sourceMappingURL");
		}
		createCachedData(): Uint8Array {
			return cachedData(this.#text);
		}
		runInContext(sandbox: object | null, ms: number, display: boolean, sigint: boolean, _breaks: boolean): unknown {
			if (!(typeof this === "object" && this !== null && #text in this)) throw new (codes().ERR_INVALID_THIS)("Script");
			const context = sandbox ? contextOf(sandbox)! : main;
			const go = () => run(context, quietly(() => prepare(this.#text, context)), this.#text, this.#name, this.#id, ms !== -1 || sigint, true);
			const inTime = () => (ms === -1 ? go() : limited(ms, go, timeout));
			try {
				return sigint ? interruptible(inTime, interrupted) : inTime();
			} catch (e: any) {
				if (display && !/^ERR_SCRIPT_EXECUTION_/.test(e?.code)) decorate(e);
				throw e;
			}
		}
	}

	/** The text of a function's body, in which a `#!` line is none. */
	const withImports = (text: string): string => {
		if (text.startsWith("#!")) text = `//${text.slice(2)}`;
		return mayImport(text) ? d.memo(`\0${text}`, () => importsRewritten(text, d.parse, true)) : text;
	};

	function compileFunctionOf(code: string, filename: string, line: number, column: number, cached: ArrayBufferView | undefined, produce: boolean, parsing: object | undefined, extensions: object[] = [], params: string[] = [], id: symbol): object {
		const text = offset(code, line, column);
		try {
			check(text, params);
		} catch (e) {
			throw syntaxError(e, text, filename, { allowReturnOutsideFunction: true });
		}
		const fn = compileIn(parsing ? contextOf(parsing)! : main, extensions, params, withImports(text), filename, id);
		if (filename) keepSource(sourceURL(filename), text);
		setPrivate(fn, kId, id);
		const result: any = { __proto__: null, function: fn, sourceURL: magic(text, "sourceURL") ?? filename, sourceMapURL: magic(text, "sourceMappingURL"), cachedDataRejected: undefined, cachedDataProduced: undefined, cachedData: undefined };
		cacheResult(result, text, cached, produce);
		return result;
	}

	const CJS = ["exports", "require", "module", "__filename", "__dirname"];
	/** A CommonJS file's function. */
	function compileCjs(text: string, filename: string, params: string[]): Function {
		const own = magic(text, "sourceURL");
		const before = `return function(${params.join(",")}){`;
		if (!own) shifted(sourceURL(filename), before.length + "(function(__kw_import){".length);
		return compileFunction(["__kw_import"], `${before}${withImports(text)}\n}`, own ? undefined : sourceURL(filename))(importer(d.symbols.vm_dynamic_import_default_internal!, filename));
	}
	const ONLY_IN_ESM = ["Cannot use import statement outside a module", "Unexpected token 'export'", "Cannot use 'import.meta' outside a module"];
	const NOT_IN_CJS = /^(?:Identifier '(?:module|exports|require|__filename|__dirname)' has already been declared|await is only valid in async functions and the top level bodies of modules|missing \) after argument list|Unexpected)/;
	/** Whether what is wrong with a script is that it is a module. */
	function isModule(e: any, text: string, name: string): boolean {
		if (!(e instanceof SyntaxError)) return false;
		if (ONLY_IN_ESM.includes(e.message)) return true;
		if (!NOT_IN_CJS.test(e.message)) return false;
		try {
			rewrite(name, text, d.parse);
			return true;
		} catch {
			return false;
		}
	}
	let warned = false;

	const binding = {
		ContextifyScript, makeContext, compileFunction: compileFunctionOf,
		compileFunctionForCJSLoader(code: string, filename: string, _sea: boolean, detect: boolean): object {
			let fn: Function | undefined, module = false;
			try {
				fn = compileCjs(code, filename, CJS);
			} catch (e) {
				module = isModule(e, code, filename);
				if (!module || !detect) syntaxError(e, code, filename, { allowReturnOutsideFunction: true });
				if (!module) throw e;
				if (!detect) {
					if (!warned) {
						warned = true;
						d.warn(`Failed to load the ES module: ${filename}. Make sure to set "type": "module" in the nearest package.json file or use the .mjs extension.`);
					}
					throw e;
				}
			}
			return { __proto__: null, cachedDataRejected: false, sourceMapURL: fn && magic(code, "sourceMappingURL", d.parse), sourceURL: fn && (magic(code, "sourceURL") ?? filename), function: fn, canParseAsESM: module };
		},
		containsModuleSyntax(code: string, filename: string, resource?: string, noCjs?: string): boolean {
			try {
				check(code, typeof noCjs === "string" ? [] : CJS);
				return false;
			} catch (e) {
				return isModule(e, code, resource ?? filename);
			}
		},
		startSigintWatchdog: () => (interrupts?.start(), true), stopSigintWatchdog: () => !!interrupts?.stop(), watchdogHasPendingSigint: () => !!interrupts?.came(),
		measureMemory(mode: number): Promise<object> {
			const used = (clock as any).memory?.usedJSHeapSize ?? 0, one = { jsMemoryEstimate: used, jsMemoryRange: [used, used] };
			return Promise.resolve(mode ? { total: one, current: one, other: Array(contexts).fill(one) } : { total: one });
		},
	};
	return {
		binding, contextOf, importer, decorate, setPrivate, syntaxError, timeout, interrupted, scope,
		setImportCallback: (f: typeof importCallback) => void (importCallback = f),
		/** import() for code that is compiled by the program itself (new Function). */
		importNow: (id: symbol, referrer: string) => importer(id, referrer),
	};
}
export type Scripts = ReturnType<typeof createScripts>;
