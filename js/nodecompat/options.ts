// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The program's own command line options, with NODE_OPTIONS, --env-file and
// --config-file: what Node's C++ (src/node_options.cc, node_dotenv.cc,
// node_config_file.cc) makes of them, over the platform's table of the options
// there are (their types and aliases). Node's lib/internal/options.js, compiled
// on the binding made here (nodemods.ts), answers getOptionValue() with the
// program's; the platform's own would tell those of the host.

import type { NodeLib } from "./nodelib.ts";

type Value = boolean | number | string | string[] | { host: string; port: number } | undefined;
interface Info {
	/** 0: allowed in NODE_OPTIONS. */
	envVarSettings: number;
	type: number;
	defaultIsTrue: boolean;
	helpText?: string;
}
interface Table {
	options: Map<string, Info>;
	aliases: Map<string, string[]>;
}
/** The binding's `types`. */
const T = { NoOp: 0, V8: 1, Boolean: 2, Integer: 3, UInteger: 4, String: 5, HostPort: 6, List: 7 };

/** For a platform that has no table: what a command line needs most. */
const FEW: Table = {
	options: new Map([["--eval", T.String], ["--print", T.Boolean], ["--version", T.Boolean], ["--require", T.List], ["--import", T.List]].map(([name, type]) =>
		[name as string, { type: type as number, envVarSettings: 1, defaultIsTrue: false }])),
	aliases: new Map([["-e", ["--eval"]], ["-p", ["--print"]], ["-pe", ["--print", "--eval"]], ["--print <arg>", ["-pe"]], ["-r", ["--require"]], ["-v", ["--version"]]]),
};

/** Options that turn on others (Implies() in node_options.cc). */
const IMPLIES: Record<string, string[]> = {
	"--eval": ["[has_eval_string]"],
	"--env-file": ["[has_env_file_string]"],
	"--env-file-if-exists": ["[has_env_file_string]"],
	"--test-random-seed": ["[has_test_random_seed]"],
	"--inspect-brk": ["--inspect"],
	"--inspect-wait": ["--inspect"],
	"--report-signal": ["--report-on-signal"],
	"--trace-env-js-stack": ["--trace-env"],
	"--trace-env-native-stack": ["--trace-env"],
	"--experimental-transform-types": ["--strip-types", "--enable-source-maps"],
	"--watch-path": ["--watch"],
};

export interface ProgramOptions {
	/** What follows the options. */
	args: string[];
	/** process.execArgv: the options as they were given. */
	execArgv: string[];
	/** V8's among them, with their values. */
	engine: ReadonlyMap<string, boolean | string>;
	/** What Node says about them on stderr. */
	message: string;
	/** Node does not take this command line: the status the program ends with then, or 0. */
	failed: number;
	/** An option that was given; undefined: it was not, and has its default. */
	given(name: string): any;
	/** The value of an option, as getOptionValue() of Node's internal/options has it. */
	option(name: string): any;
	/** internalBinding("options") for the program. */
	binding(): Record<string, unknown>;
}

export interface OptionsDeps {
	lib: NodeLib | undefined;
	/** The program's environment: what an --env-file has is put there. */
	env: Record<string, string>;
	/** The program may have an inspector. */
	inspect?: boolean;
	/** The program's argv[0], which errors start with. */
	argv0?: string;
	/** A file by its name from the working directory; undefined: there is none. */
	readFile(name: string): string | undefined;
	/** Whether the engine has an option that Node has none of; where nobody can say, it is taken. */
	isEngines?(name: string): boolean;
	/** A worker thread of the program's: its options are those `argv` has. */
	worker: boolean;
}

/** Where --config-file without a name looks. */
const CONFIG = "node.config.json";
const CONFIG_FLAGS = ["--config-file", "--experimental-config-file", "--experimental-default-config-file"];

/** ParseNodeOptionsEnvVar() of node_options.cc: NODE_OPTIONS as a list. */
function words(text: string): string[] {
	const list: string[] = [];
	let quoted = false, next = true;
	for (let i = 0; i < text.length; i++) {
		let c = text[i]!;
		if (c === "\\" && quoted) {
			if (i + 1 === text.length) throw new Error("invalid value for NODE_OPTIONS (invalid escape)");
			c = text[++i]!;
		} else if (c === " " && !quoted) {
			next = true;
			continue;
		} else if (c === '"') {
			quoted = !quoted;
			continue;
		}
		if (next) list.push(c);
		else list[list.length - 1] += c;
		next = false;
	}
	if (quoted) throw new Error("invalid value for NODE_OPTIONS (unterminated string)");
	return list;
}

export function parseOptions(argv: readonly string[], d: OptionsDeps): ProgramOptions {
	const { lib, env } = d;
	// They are read while the program runs, which can put its own functions in Map.prototype.
	const { get } = Map.prototype;
	const given = Object.assign(new Map<string, Value>(), { get });
	const engine = new Map<string, boolean | string>();
	let platform: any, table: Table | undefined;
	const info = (): Table => {
		if (table) return table;
		platform = lib?.internalBinding("options");
		// Where there is no Node, its table is written down (web/bundle-lib.ts).
		const written = platform?.table?.();
		if (written) {
			platform = {
				...platform,
				getCLIOptionsInfo: () => ({ options: new Map(written.options), aliases: new Map(written.aliases) }),
				getCLIOptionsValues: () => written.defaults,
				getEnvOptionsInputType: () => written.env,
				getNamespaceOptionsInputType: () => new Map(written.namespaces),
				parseNodeOptionsEnvVar: words,
			};
		}
		return (table = platform?.getCLIOptionsInfo() ?? FEW);
	};

	/** Those of --env-file and --env-file-if-exists, in their order. */
	const envFiles: [option: string, file: string][] = [];

	/** Take the options off the front of `args`; what is wrong with them, if something is. */
	function parse(args: string[], inEnv: boolean): string | undefined {
		const notInEnv = (name: string) => `${name} is not allowed in NODE_OPTIONS`;
		while (args.length && args[0]!.length > 1 && args[0]![0] === "-") {
			const { options, aliases } = info();
			const arg = args.shift()!;
			if (arg === "--") return inEnv ? notInEnv(arg) : undefined;
			const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
			let name = equals < 0 ? arg : arg.slice(0, equals);
			const original = equals < 0 ? name : `${name}=`;
			name = name.slice(0, 2) + name.slice(2).replaceAll("_", "-");
			const negated = name.startsWith("--no-");
			if (negated) name = `--${name.slice(5)}`;
			for (let expanded = false; ;) {
				const alias: string[] | undefined = (equals >= 0 && aliases.get(`${name}=`)) || (args.length && args[0]![0] !== "-" && !expanded && aliases.get(`${name} <arg>`)) || aliases.get(name);
				if (!alias) break;
				name = alias[0]!;
				args.unshift(...alias.slice(1));
				expanded ||= alias.length > 1;
			}
			// Another name for the same option.
			name = /^Legacy alias for (--\S+)$/.exec(options.get(name)?.helpText ?? "")?.[1] ?? name;
			const option = options.get(name);
			if (inEnv && (!option || option.envVarSettings !== 0)) return notInEnv(original);
			if (!negated) for (const other of IMPLIES[name] ?? []) given.set(other, true);
			// One of V8's (flags.ts).
			if (!option || option.type === T.V8) {
				engine.set(name, equals < 0 ? !negated : arg.slice(equals + 1));
				given.set(name, !negated);
			}
			if (!option) {
				if (!d.worker && d.isEngines?.(name) === false) return `bad option: ${arg}`;
				continue;
			}
			const { type } = option;
			if (negated && type !== T.Boolean && type !== T.V8) return `${arg} is an invalid negation because it is not a boolean option`;
			if (type === T.Boolean || type === T.V8) given.set(name, !negated);
			if (type <= T.Boolean) continue;
			// Alone, it lists the scripts there are (taskrun.ts).
			if (name === "--run" && equals < 0 && (!args.length || args[0]![0] === "-")) {
				given.set(name, "");
				continue;
			}
			let value = equals < 0 ? args.shift() : arg.slice(equals + 1);
			if (value === undefined || (equals < 0 ? value[0] === "-" : !value)) return `${original} requires an argument`;
			if (equals < 0 && value.startsWith("\\-")) value = value.slice(1);
			if (type === T.String) given.set(name, value);
			else if (type === T.List) {
				if (name.startsWith("--env-file")) envFiles.push([name, value]);
				given.set(name, [...((given.get(name) as string[]) ?? []), value]);
			}
			else if (type === T.HostPort) {
				const [, host, port] = /^(?:(.*):)?(\d+)$/.exec(value) ?? [undefined, value, undefined];
				given.set(name, { host: host?.replace(/^\[(.*)\]$/, "$1") ?? "127.0.0.1", port: port === undefined ? 9229 : Number(port) });
			} else given.set(name, Number.parseInt(value, 10) || 0);
		}
		return undefined;
	}

	/** CheckOptions() of node_options.cc. */
	function check(args: string[]): string | undefined {
		const has = (name: string) => !!given.get(name);
		const trace = given.get("--trace-require-module");
		if (trace !== undefined && trace !== "all" && trace !== "no-node-modules") return "invalid value for --trace-require-module";
		const both = (a: string, b: string) => `either ${a} or ${b} can be used, not both`;
		if (has("--debug") || has("--debug-brk")) return "[DEP0062]: `node --debug` and `node --debug-brk` are invalid. Please use `node --inspect` and `node --inspect-brk` instead.";
		for (const [kind, interval] of [["--cpu-prof", 1000], ["--heap-prof", 512 * 1024]] as const) {
			if (has(kind)) continue;
			// (The default is taken: the test runner gives its children all options.)
			for (const more of ["name", "dir", "interval"]) if (given.has(`${kind}-${more}`) && ![interval, ""].includes(given.get(`${kind}-${more}`) as number)) return `${kind}-${more} must be used with ${kind}`;
		}
		if (given.has("--use-largepages") && !["off", "on", "silent"].includes(given.get("--use-largepages") as string)) return "invalid value for --use-largepages";
		// They make or start from an image of an engine's heap, which a worker cannot do.
		for (const name of ["--build-snapshot", "--build-snapshot-config", "--snapshot-blob", "--build-sea"]) if (has(name)) return `${name} is not supported by nodecompat`;
		if (has("--check") && has("[has_eval_string]")) return both("--check", "--eval");
		if (has("--tls-min-v1.3") && has("--tls-max-v1.2")) return both("--tls-min-v1.3", "--tls-max-v1.2");
		if (has("--use-openssl-ca") && has("--use-bundled-ca")) return both("--use-openssl-ca", "--use-bundled-ca");
		if (has("--use-openssl-ca") && has("--use-system-ca")) return both("--use-openssl-ca", "--use-system-ca");
		const rejections = given.get("--unhandled-rejections") as string | undefined;
		if (rejections && !["warn-with-error-codes", "throw", "strict", "warn", "none"].includes(rejections)) return "invalid value for --unhandled-rejections";
		if (has("--test")) {
			const isolation = given.get("--test-isolation");
			if (isolation !== undefined && isolation !== "none" && isolation !== "process") return "invalid value for --test-isolation";
			if (has("--check")) return both("--test", "--check");
			if (has("[has_eval_string]")) return both("--test", "--eval");
			if (has("--interactive")) return both("--test", "--interactive");
			if (has("--test-force-exit") && has("--watch")) return both("--watch", "--test-force-exit");
		} else if (has("--watch")) {
			if (has("--check")) return both("--watch", "--check");
			if (has("[has_eval_string]")) return both("--watch", "--eval");
			if (has("--interactive")) return both("--watch", "--interactive");
			if (!has("--watch-path") && !args.length) return "--watch requires specifying a file";
		}
		return undefined;
	}

	/** The variables that stand for an option (HandleEnvOptions() of node_options.cc). */
	const fromEnv = (): void => {
		for (const name of ["--pending-deprecation", "--preserve-symlinks", "--preserve-symlinks-main"]) if (env[`NODE_${name.slice(2).replaceAll("-", "_").toUpperCase()}`] === "1") given.set(name, true);
		if (env.NODE_REDIRECT_WARNINGS && !given.get("--redirect-warnings")) given.set("--redirect-warnings", env.NODE_REDIRECT_WARNINGS);
	};

	let message = "";
	/** The options an --env-file or a --config-file among those of the command line has. */
	function files(): { nodeOptions?: string; config: string[]; others: string[]; error?: string } {
		const config: string[] = [], others: string[] = [];
		let nodeOptions: string | undefined;
		const found = { config, others };
		for (const [kind, file] of envFiles) {
			const text = d.readFile(file);
			if (text === undefined && kind === "--env-file") return { ...found, error: `${file}: not found` };
			if (text === undefined) message += `${file} not found. Continuing without it.\n`;
			else {
				const vars = (lib!.require("util") as typeof import("node:util")).parseEnv(text) as Record<string, string>;
				if (env.NODE_OPTIONS === undefined) nodeOptions = vars.NODE_OPTIONS ?? nodeOptions;
				// Not under --watch: the process it starts reads the file, each time anew.
				if (!given.get("--watch")) for (const [k, v] of Object.entries(vars)) if (!inherited.has(k)) env[k] = v;
			}
		}
		const file = given.get("--config-file") as string | undefined;
		if (!file) return { ...found, nodeOptions };
		const bad = (why: string) => {
			message += `${why}\n`;
			return { ...found, error: `${file}: invalid content` };
		};
		const text = d.readFile(file);
		if (text === undefined) {
			message += `Cannot read configuration from ${file}: no such file or directory\n`;
			return { ...found, error: `${file}: not found` };
		}
		let all: Record<string, Record<string, unknown>>;
		try {
			all = JSON.parse(text);
		} catch {
			return bad(`Can't parse ${file}`);
		}
		const spaces = platform.getNamespaceOptionsInputType() as Map<string, Record<string, { type: string }>>;
		for (const [space, options] of Object.entries(all)) {
			if (space === "$schema") continue;
			const known = space === "nodeOptions" ? platform.getEnvOptionsInputType() as Record<string, { type: string }> : spaces.get(space);
			if (!known) return bad(`Unknown namespace ${space}`);
			const to = space === "nodeOptions" ? config : others;
			// Naming one asks for what it is about: "test" for --test.
			if (to === others && !(space in options) && `--${space}` in known) to.push(`--${space}`);
			for (const [key, value] of Object.entries(options)) {
				const name = `--${key}`, type = known[name]?.type;
				if (!type) return bad(`Unknown or not allowed option ${key} for namespace ${space}`);
				const list = type === "array" && Array.isArray(value) ? value : [value];
				if (list.some((v) => typeof v !== (type === "array" ? "string" : type))) return bad(`Invalid value for ${name}`);
				for (const v of list) to.push(type === "boolean" ? (v ? name : `--no-${key}`) : `${name}=${v}`);
			}
		}
		return { ...found, nodeOptions };
	}

	const line = argv.map((a, i) => (CONFIG_FLAGS.includes(a) && !d.worker && !argv.slice(0, i).includes("--") ? `--config-file=${CONFIG}` : a));
	const inherited = new Set(Object.keys(env));
	let args = [...line];
	let error = parse(args, false);
	const more = !error && !d.worker && lib && ["--env-file", "--env-file-if-exists", "--config-file"].some((n) => given.has(n)) ? files() : undefined;
	error ??= more?.error;
	const nodeOptions = env.NODE_OPTIONS && inherited.has("NODE_OPTIONS") ? env.NODE_OPTIONS : more?.nodeOptions;
	if (!error && lib && (nodeOptions || more)) {
		// Once more, in the order they count: the last wins.
		given.clear();
		engine.clear();
		info();
		if (!inherited.has("NODE_OPTIONS")) error = parse([...(more?.config ?? [])], true);
		try {
			error ??= nodeOptions ? parse(platform.parseNodeOptionsEnvVar(nodeOptions), true) : undefined;
		} catch (e) {
			error = (e as Error).message.trim();
		}
		error ??= parse([...(more?.others ?? [])], false) ?? parse((args = [...line]), false);
	}
	const taken = line.slice(0, line.length - args.length);
	if (taken.at(-1) === "--") taken.pop();
	error ??= check(args);
	// No release line that this is has a fix it can take back.
	const revert = given.get("--security-revert") as string[] | undefined;
	const unknown = revert?.length && !error;
	if (unknown) error = `Error: Attempt to revert an unknown CVE [${revert[0]}]`;
	fromEnv();
	// With the permission model there are no native modules unless allowed (Environment's constructor), nor what a package has for them.
	if ((given.get("--permission") || given.get("--permission-audit")) && !given.get("--allow-addons")) given.set("--addons", false);
	if (error) message += `${d.argv0 ?? "node"}: ${error}\n`;

	const values = (): Record<string, Value> => {
		const all: Record<string, Value> = Object.create(null);
		const { options } = info();
		const theirs = (platform?.getCLIOptionsValues() ?? {}) as Record<string, Value>;
		for (const [name, { type, envVarSettings, defaultIsTrue }] of options) {
			// The defaults of numbers and strings are in the platform's values only. Those that cannot be in NODE_OPTIONS have none.
			let v = given.get(name);
			if (type === T.Boolean) all[`--no-${name.slice(2)}`] = !(v ??= defaultIsTrue);
			else if (type === T.List) v = [...((v as string[]) ?? [])];
			else if (type === T.String) v ??= envVarSettings === 0 ? theirs[name] : "";
			else if (type > T.Boolean) v ??= envVarSettings === 0 ? theirs[name] : 0;
			all[name] = v;
		}
		return all;
	};
	let all: Record<string, Value> | undefined;
	return {
		args, execArgv: taken, engine, message, failed: unknown ? 12 : error ? 9 : 0,
		given: (name) => given.get(name),
		option: (name) => (all ??= values())[name],
		binding() {
			info();
			return {
				...platform,
				getCLIOptionsInfo() {
					const { options, aliases } = platform.getCLIOptionsInfo() as Table;
					// As in a Node without an inspector, which process.features says this is.
					if (!d.inspect) {
						const isIts = (name: string) => name.startsWith("--inspect");
						for (const name of [...options.keys()]) if (isIts(name)) options.delete(name);
						for (const [name, to] of [...aliases]) if (to.some(isIts)) aliases.delete(name);
					}
					return { options, aliases };
				},
				getCLIOptionsValues: values,
				getOptionsAsFlags() {
					const flags: string[] = [];
					const all = values();
					for (const [name, { type, defaultIsTrue }] of info().options) {
						const v = all[name];
						if (name[0] === "[" || type <= T.V8) continue;
						if (type === T.Boolean) {
							if (v !== defaultIsTrue) flags.push(v ? name : `--no-${name.slice(2)}`);
						} else if (type === T.List) for (const one of v as string[]) flags.push(`${name}=${one}`);
						else if (type === T.HostPort) flags.push(`${name}=${(v as { host: string }).host}:${(v as { port: number }).port}`);
						else if (v !== "") flags.push(`${name}=${v}`);
					}
					return flags;
				},
			};
		},
	};
}
