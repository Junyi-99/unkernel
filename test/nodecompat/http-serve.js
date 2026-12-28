// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Junyi-99
// A server for the guest's own programs: run in the background, then `wget -qO- http://127.0.0.1:3000/hi`.
// Exits after the number of requests in argv[2] (default 3).
const http = require("http");
let left = +process.argv[2] || 3;
const server = http.createServer((req, res) => {
	console.log("request", req.method, req.url, req.headers["user-agent"] ? "ua" : "no-ua", req.socket.remoteAddress);
	let body = "";
	req.on("data", (c) => (body += c));
	req.on("end", () => {
		res.writeHead(200, { "Content-Type": "text/plain" });
		res.end(`hello from nodecompat ${req.url} ${body}\n`);
		if (--left === 0) server.close();
	});
});
server.listen(3000, () => console.log("listening", JSON.stringify(server.address())));
server.on("close", () => console.log("server closed"));
