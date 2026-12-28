// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Junyi-99
// Latency of child processes: spawnSync and async spawn of /bin/true (prints times; not diffed).
const cp = require("child_process");
const N = 30;
let t = process.hrtime.bigint();
for (let i = 0; i < N; i++) cp.spawnSync("/bin/true");
console.log("spawnSync /bin/true:", (Number(process.hrtime.bigint() - t) / 1e6 / N).toFixed(2), "ms each");
t = process.hrtime.bigint();
let i = 0;
(function next() {
	if (i++ === N) return console.log("spawn+close /bin/true:", (Number(process.hrtime.bigint() - t) / 1e6 / N).toFixed(2), "ms each");
	cp.spawn("/bin/true").on("close", next);
})();
