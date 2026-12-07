// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// worker_threads from an ES module: the worker is this very file (ESM), and another worker is a CommonJS file given by URL.
import { Worker, isMainThread, parentPort, workerData, threadId } from "node:worker_threads";
import fs, { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

if (!isMainThread) {
	const m = await import("node:path");
	const text = readFileSync(workerData.file, "utf8");
	parentPort.postMessage({ text, tla: await Promise.resolve("tla-in-worker"), threadOk: threadId > 0, sep: m.sep, url: path.basename(import.meta.url) });
} else {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wke-"));
	const file = path.join(dir, "in.txt");
	fs.writeFileSync(file, "esm worker input");
	const run = (w) => new Promise((res, rej) => { let m; w.once("message", (x) => (m = x)); w.once("error", rej); w.once("exit", (c) => res([m, c])); });
	console.log(JSON.stringify(await run(new Worker(new URL(import.meta.url), { workerData: { file } }))));
	fs.writeFileSync(path.join(dir, "w.cjs"), "const { parentPort, workerData } = require('node:worker_threads'); import('node:fs').then((fs) => parentPort.postMessage({ via: 'cjs worker', size: fs.statSync(workerData.file).size }));");
	console.log(JSON.stringify(await run(new Worker(new URL("file://" + path.join(dir, "w.cjs")), { workerData: { file } }))));
	fs.writeFileSync(path.join(dir, "w.mjs"), "import { parentPort } from 'node:worker_threads'; import cjs from './c.cjs'; parentPort.postMessage(cjs);");
	fs.writeFileSync(path.join(dir, "c.cjs"), "module.exports = { fromCjs: true };");
	console.log(JSON.stringify(await run(new Worker(path.join(dir, "w.mjs")))));
	fs.rmSync(dir, { recursive: true });
}
