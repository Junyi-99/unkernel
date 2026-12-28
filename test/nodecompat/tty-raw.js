// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Junyi-99
// A terminal program: raw mode, keys as they are typed, window size. Needs a terminal: type keys, q ends.
const show = (...a) => process.stdout.write(a.join(" ") + "\n");
process.stdin.setRawMode(true);
process.stdout.on("resize", () => show("resize", process.stdout.columns, process.stdout.rows));
show("ready", process.stdin.isTTY, process.stdin.isRaw, process.stdout.columns, process.stdout.rows);
process.stdin.on("data", (d) => {
	show("key", JSON.stringify(d.toString()));
	if (d.toString() === "q") {
		process.stdin.setRawMode(false);
		process.exit(0);
	}
});
