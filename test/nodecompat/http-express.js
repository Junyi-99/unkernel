// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Junyi-99
// express on nodecompat's http (needs `express` resolvable, e.g. NODE_PATH=.../node_modules; skipped without it),
// with fetch() as the client.
let express;
try { express = require("express"); } catch { console.log("express not installed: skipped"); process.exit(0); }
const log = (...a) => console.log(...a);
const app = express();
app.use(express.json());
app.use((req, res, next) => { res.set("X-Powered", "test"); next(); });
app.get("/", (req, res) => res.send("home"));
app.get("/users/:id", (req, res) => res.json({ id: req.params.id, q: req.query }));
app.post("/items", (req, res) => res.status(201).json({ got: req.body, type: req.get("content-type") }));
app.get("/redir", (req, res) => res.redirect("/users/9"));
app.get("/err", (req, res, next) => next(new Error("boom")));
app.get("/stream", (req, res) => { res.type("text/plain"); for (let i = 0; i < 5; i++) res.write(`line ${i}\n`); res.end(); });
app.get("/html", (req, res) => res.send("<h1>x</h1>"));
app.get("/buf", (req, res) => res.send(Buffer.from("bytes")));
app.use((err, req, res, next) => res.status(500).send("handled: " + err.message));
app.use((req, res) => res.status(404).send("nope"));

const server = app.listen(0, async () => {
	const base = `http://127.0.0.1:${server.address().port}`;
	const show = async (p, init) => {
		const r = await fetch(base + p, init);
		const t = await r.text();
		log(p, r.status, r.redirected, r.headers.get("content-type"), r.headers.get("x-powered"), r.headers.get("etag") ? "etag" : "-", JSON.stringify(t));
	};
	await show("/");
	await show("/users/42?a=1&b=two");
	await show("/items", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ a: [1, 2] }) });
	await show("/redir");
	await show("/err");
	await show("/stream");
	await show("/html");
	await show("/buf");
	await show("/missing");
	server.close(() => log("closed"));
});
