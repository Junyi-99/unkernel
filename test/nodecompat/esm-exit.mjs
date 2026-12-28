// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Exit behavior of an ES module main: node esm-exit.mjs throw|exit|code|reject|beforeExit|missing
const mode = process.argv[2];
process.on("exit", (c) => console.log("exit event", c));
if (mode === "throw") throw new Error("thrown at top level");
if (mode === "exit") { console.log("exiting"); process.exit(4); }
if (mode === "code") process.exitCode = 3;
if (mode === "reject") await Promise.reject(new Error("rejected"));
if (mode === "missing") await import("./does-not-exist.mjs");
if (mode === "beforeExit") {
	let n = 0;
	process.on("beforeExit", () => { if (n++ === 0) setTimeout(() => console.log("revived"), 5); });
}
console.log("end of", mode);
