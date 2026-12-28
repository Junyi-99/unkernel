// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Junyi-99
console.log("child args", process.argv.slice(2).join(","), typeof process.send, process.connected);
process.send({ hello: "world", n: 1 });
process.on("message", (m) => {
	console.log("child got", JSON.stringify(m));
	process.disconnect();
});
