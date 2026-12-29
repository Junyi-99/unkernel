// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// `node --run NAME`: a script of the nearest package.json, run by the shell.
// Node does this in C++ (src/node_task_runner.cc), before it starts a program;
// the messages and exit codes are those of it.

export interface TaskDeps {
	fs: typeof import("node:fs");
	path: typeof import("node:path").posix;
	spawn: typeof import("node:child_process").spawn;
	cwd: string;
	env: Record<string, string | undefined>;
	writeErr(text: string): void;
	exit(code: number): void;
}

/** A word for the shell. */
const quote = (word: string) => (word && !/[\t\n\r "#$&'()*;<>?\\`|~{}![\]]/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`);

/** `name`: "" lists the scripts there are. `more`: what follows `--`. */
export function runTask(name: string, more: readonly string[], d: TaskDeps): void {
	const { fs, path } = d;
	const fail = (message: string, code = 1) => {
		d.writeErr(message);
		d.exit(code);
	};
	const bins: string[] = [];
	let file: string | undefined;
	for (let dir = d.cwd; ; dir = path.dirname(dir)) {
		const bin = path.join(dir, "node_modules/.bin");
		if (fs.statSync(bin, { throwIfNoEntry: false })?.isDirectory()) bins.push(bin);
		if (!file && fs.existsSync(path.join(dir, "package.json"))) file = path.join(dir, "package.json");
		if (dir === path.dirname(dir)) break;
	}
	if (!file) return fail(`Can't find package.json for directory ${d.cwd}\n`);
	let root: any;
	try {
		root = JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return fail(`Can't parse ${file}\n`);
	}
	const isObject = (v: unknown) => typeof v === "object" && v !== null && !Array.isArray(v);
	if (!isObject(root)) return fail(`Root value unexpected not an object for ${file}\n\n`);
	const { scripts } = root;
	if (!isObject(scripts)) return fail(`Can't find "scripts" field in ${file}\n`);
	const list = `Available scripts are:\n${Object.entries(scripts).filter(([, v]) => typeof v === "string").map(([k, v]) => `  ${k}: ${v}\n`).join("")}`;
	if (!name) return fail(list, 9);
	if (!Object.hasOwn(scripts, name)) return fail(`Missing script: "${name}" for ${file}\n\n${list}`);
	if (typeof scripts[name] !== "string") return fail(`Script "${name}" is unexpectedly not a string for ${file}\n\n`);
	const command = [scripts[name], ...more.map(quote)].join(" ");
	d.spawn("/bin/sh", ["-c", command], {
		cwd: path.dirname(file),
		stdio: "inherit",
		env: { ...d.env, NODE_RUN_SCRIPT_NAME: name, NODE_RUN_PACKAGE_JSON_PATH: file, PATH: [...bins, ...(d.env.PATH ? [d.env.PATH] : [])].join(":") },
	}).on("error", (e) => fail(`${e.message}\n`)).on("exit", (code) => d.exit(code ? 1 : 0));
}
