// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// require(): what it finds, in which order, and that it sees files as they are at that moment. Run unchanged under real Node and as the guest's node.
const fs = require("fs"), path = require("path"), os = require("os");
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cjs-resolve-")));
const put = (f, text) => { f = path.join(root, f); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
const exp = (v) => `module.exports = ${JSON.stringify(v)};`;
const show = (v) => JSON.stringify(v, (k, x) => (typeof x === "string" ? x.replaceAll(root, "<root>") : x));
const t = (name, f) => { try { console.log(name, show(f())); } catch (e) { console.log(name, "THROW", e.code ?? e.name, String(e.message).replaceAll(root, "<root>").split("\n")[0]); } };
put("main.js", "module.exports = require;");
const req = require(path.join(root, "main.js"));

// extensions, in order; a name with one; a directory next to a file
put("a", exp("bare")); put("a.js", exp("a.js")); put("b.js", exp("b.js")); put("b.json", '"b.json"'); put("c.json", '{"c":1}'); put("c/index.js", exp("c/index.js"));
put("d/index.json", '"d/index.json"'); put("e.min.js", exp("e.min.js")); put("f.txt", exp("f.txt")); put("g.cjs", exp("g.cjs")); put("h.js/index.js", exp("h.js/index.js"));
for (const r of ["./a", "./a.js", "./b", "./b.json", "./c", "./c/", "./d", "./e.min", "./f.txt", "./g", "./g.cjs", "./h", "./h.js", "./none", ".", "./c/../b"]) t(r, () => [req(r), req.resolve(r)]);
// main: a file, one without extension, a directory, missing, not a string
put("p1/package.json", '{"main":"lib/x.js"}'); put("p1/lib/x.js", exp("p1")); put("p2/package.json", '{"main":"lib/x"}'); put("p2/lib/x.js", exp("p2"));
put("p3/package.json", '{"main":"lib"}'); put("p3/lib/index.js", exp("p3")); put("p4/package.json", '{"main":"gone.js"}'); put("p4/index.js", exp("p4")); put("p5/package.json", '{"main":7}'); put("p5/index.js", exp("p5"));
for (const r of ["./p1", "./p2", "./p3", "./p4", "./p5"]) t(r, () => [req(r), req.resolve(r)]);
// packages: nearest first, exports, subpaths, scoped, a file in node_modules, themselves, imports
put("node_modules/m/package.json", '{"name":"m","version":"1"}'); put("node_modules/m/index.js", exp("outer m")); put("node_modules/m/sub/x.js", exp("m/sub/x")); put("node_modules/one.js", exp("one.js"));
put("in/node_modules/m/index.js", exp("inner m")); put("in/deep/r.js", "module.exports = require;");
put("node_modules/@s/q/package.json", '{"name":"@s/q","exports":{".":{"import":"./i.mjs","require":"./r.cjs"},"./x/*":"./lib/*.js","./no":null}}'); put("node_modules/@s/q/r.cjs", 'module.exports = ["@s/q", require("@s/q/x/one")];'); put("node_modules/@s/q/lib/one.js", exp("@s/q one"));
put("node_modules/imp/package.json", '{"name":"imp","imports":{"#in":"./in.js","#dep":"m"}}'); put("node_modules/imp/index.js", 'module.exports = [require("#in"), require("#dep")];'); put("node_modules/imp/in.js", exp("#in"));
const deep = req("./in/deep/r.js");
for (const r of ["m", "m/sub/x", "m/none", "one", "@s/q", "@s/q/x/one", "@s/q/r.cjs", "@s/q/no", "imp", "nope", "@s/nope"]) t(r, () => [req(r), req.resolve(r)]);
t("inner", () => [deep("m"), deep.resolve("m"), deep("one")]);
// links: the real path counts, once
fs.symlinkSync(path.join(root, "p1"), path.join(root, "node_modules/linked")); fs.symlinkSync("b.js", path.join(root, "bl.js")); fs.symlinkSync("gone.js", path.join(root, "dangling.js"));
t("link", () => [req("linked") === req("./p1"), req.resolve("linked"), req("./bl") === req("./b"), req.resolve("./bl")]); t("dangling", () => req("./dangling"));
// marks and first lines
put("bom.js", "\ufeff" + exp("bom.js")); put("bom.json", '\ufeff"bom.json"'); put("bang.js", "#!/usr/bin/env node\n" + exp("bang")); put("utf.js", exp("héllo ☃ 😀")); put("empty.js", ""); put("bad.json", "{"); put("bad.js", "let let = 1");
for (const r of ["./bom", "./bom.json", "./bang", "./utf", "./empty", "./bad.json", "./bad"]) t(r, () => req(r));
put("badpkg/package.json", "{"); put("badpkg/index.js", exp(1)); t("bad package.json", () => req("./badpkg"));
// files as they are now: made, changed or removed between looking and loading, by the module itself too
t("resolve, then change", () => { put("ch.js", exp("old")); const p = req.resolve("./ch"); put("ch.js", exp("new")); return [req("./ch"), req(p)]; });
t("make, then require", () => { put("gen/new.js", exp("made")); return req("./gen/new"); });
put("maker.js", `require("fs").writeFileSync(__dirname + "/made-inside.js", "module.exports = 'made inside'"); require("fs").writeFileSync(__dirname + "/later.js", "module.exports = 'second'"); module.exports = [require("./made-inside"), require("./later")];`); put("later.js", exp("first"));
t("made while loading", () => req("./maker"));
put("pk/package.json", '{"main":"one.js"}'); put("pk/one.js", 'require("fs").writeFileSync(__dirname + "/two.js", "module.exports = 2"); module.exports = require("./two");'); put("pk/two.js", exp(1)); t("changed by its parent", () => req("./pk"));
t("again after deleting", () => { req("./b"); fs.unlinkSync(path.join(root, "b.js")); return req("./b"); });
t("a throwing module", () => { put("thr.js", 'throw new RangeError("from thr")'); try { req("./thr"); } catch (e) { put("thr.js", exp("mended")); return [e.message, req("./thr")]; } });
t("cycle", () => { put("cy1.js", 'exports.a = 1; exports.b = require("./cy2").b; exports.done = true;'); put("cy2.js", 'const c = require("./cy1"); exports.b = [c.a, c.done === undefined];'); return req("./cy1"); });
// a program's own readFileSync() is asked
t("patched readFileSync", () => { put("pat.js", exp("disk")); const { readFileSync } = fs; fs.readFileSync = function (f, ...r) { return String(f).endsWith("pat.js") ? 'module.exports = "patched"' : readFileSync.call(this, f, ...r); }; try { return req("./pat"); } finally { fs.readFileSync = readFileSync; } });
fs.rmSync(root, { recursive: true });
