// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A CommonJS program that uses ES modules: import(), require(esm), a typeless .js that is an ES module.
const fs = require("fs"), os = require("os"), path = require("path");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "esmc-"));
const w = (f, s) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), s); };
w("a.mjs", 'export const a = 1; export default "A"; export const url = import.meta.url.split("/").pop();');
w("b.js", 'import { a } from "./a.mjs"; export const b = a + 1;');       // typeless: sniffed as ESM
w("c/package.json", '{"type":"module"}');
w("c/index.js", 'export default "c-index"; export const meta = import.meta.filename.split("/").slice(-2).join("/");');
w("d.cjs", "const d = 4; module.exports = { d };");
w("tla.mjs", 'await new Promise((r) => setTimeout(r, 10)); export const t = "tla-done";');
w("fail.mjs", 'throw new Error("fail-in-esm");');
w("syntax.mjs", 'export const = 1;');
w("e.js", 'const x = await Promise.resolve(5); module.exports = x;');  // CJS with await: stays an error in real node 24? (detect-module treats it as ESM)
const log = (...v) => console.log(...v.map((x) => (typeof x === "string" ? x : x === undefined ? "undefined" : JSON.stringify(x))));
(async () => {
	const t = async (name, f) => { try { log(name, await f()); } catch (e) { log(name, "THROW", e.name, String(e.code)); } };
	await t("import()", async () => { const m = await import(path.join(dir, "a.mjs")); return [m.a, m.default, m.url]; });
	await t("import() url", async () => (await import("file://" + path.join(dir, "a.mjs"))).a);
	await t("import() typeless", async () => (await import(path.join(dir, "b.js"))).b);
	await t("import() dir pkg", async () => { const m = await import(path.join(dir, "c/index.js")); return [m.default, m.meta]; });
	await t("import() cjs", async () => (await import(path.join(dir, "d.cjs"))).d);
	await t("import() relative", async () => (await import("./nothing-here.mjs")));
	await t("import() tla", async () => (await import(path.join(dir, "tla.mjs"))).t);
	await t("import() throws", () => import(path.join(dir, "fail.mjs")));
	await t("import() syntax", () => import(path.join(dir, "syntax.mjs")));
	await t("import() builtin", async () => typeof (await import("node:fs")).readFileSync);
	await t("require(esm)", () => require(path.join(dir, "a.mjs")).a);
	await t("require(typeless esm)", () => require(path.join(dir, "b.js")).b);
	await t("require(type module)", () => require(path.join(dir, "c")).default);
	await t("require(esm) tla", () => require(path.join(dir, "tla.mjs")));
	await t("require(esm) throws", () => require(path.join(dir, "fail.mjs")));
	await t("require(esm) missing", () => require(path.join(dir, "zzz.mjs")));
	await t("require cache shared", async () => { const m = await import(path.join(dir, "d.cjs")); return m.default === require(path.join(dir, "d.cjs")); });
	await t("eval import", async () => new Function("p", "return import(p)")(path.join(dir, "a.mjs")).then((m) => m.a));
	fs.rmSync(dir, { recursive: true });
})();
