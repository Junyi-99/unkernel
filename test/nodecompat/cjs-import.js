// import() in a CommonJS file, where the browser has to find it: in code, and next to comments and strings that
// have one too. Prints one line each; the same on Node.
/** @type {import("node:path").ParsedPath} */
/* import("node:none") */ // import("node:none")
const said = [];
const say = (name, p) => void said.push(p.then((m) => `${name}: ${typeof m.default}`, (e) => `${name}: ${e.code}`));
/**
 * @param {import("node:fs").Stats} a
 */ say("after a comment's end", import("node:fs"));
const inText = `
// ${say("in a template's line that looks like a comment", import("node:os"))}
 * @x ${say("in one that looks like a type", import("node:url"))}`;
const cut = 'a\
// b'; say("after a string over two lines", import("node:util"));
say("with a comment in it", import /* a */ ("node:path"));
say("over lines", import // b
	("node:events"));
(0, eval)(`globalThis.p = import("node:vm")`);
say("in an eval", globalThis.p);
say("not there", import("./none.js"));
Promise.all(said).then((lines) => console.log(lines.join("\n")));
console.log(inText.split("\n").length, cut, "import('node:fs')");
