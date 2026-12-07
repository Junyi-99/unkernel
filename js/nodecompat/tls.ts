// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Node's `tls` over nodecompat's `net`: the platform's TLSSocket wraps a
// duplex stream (here a guest socket) without touching the host's network,
// so only the sockets are the guest's; certificates are checked against
// the platform's built-in root store (the guest's own /etc/ssl is not read).

export interface TlsDeps {
	net: any;
	host: typeof import("node:tls");
}

export function createTls(d: TlsDeps) {
	const { net, host } = d;

	function connect(...args: any[]): any {
		let cb: any;
		if (typeof args[args.length - 1] === "function") cb = args.pop();
		let options: any;
		if (args[0] && typeof args[0] === "object") options = { ...args[0] };
		else {
			options = {};
			if (typeof args[0] === "number" || (typeof args[0] === "string" && /^\d+$/.test(args[0]))) {
				options.port = Number(args[0]);
				if (typeof args[1] === "string") options.host = args[1];
				if (args[1] && typeof args[1] === "object") Object.assign(options, args[1]);
			} else if (typeof args[0] === "string") options.path = args[0];
			if (args[2] && typeof args[2] === "object") Object.assign(options, args[2]);
		}
		const hostname = options.host || "localhost";
		const raw = options.socket ?? net.connect(options.path ? { path: options.path, allowHalfOpen: true } : { port: options.port, host: hostname, allowHalfOpen: true });
		const o: any = { ...options, socket: raw, host: hostname };
		delete o.path;
		if (o.servername === undefined && !net.isIP(hostname)) o.servername = hostname;
		const t = host.connect(o, cb);
		if (!options.socket) closeWith(t, raw);
		// ref/unref are the guest socket's (the platform's TLSSocket has no handle of ours).
		(t as any).ref = () => (raw.ref(), t);
		(t as any).unref = () => (raw.unref(), t);
		return t;
	}

	// The platform's TLSSocket does not close the stream it runs on: the connection below, which allows
	// half-open, would stay and keep a closing server waiting.
	const closeWith = (t: any, raw: any): void => {
		t.once("close", () => {
			if (raw.destroyed) return;
			if (raw.writableFinished) return void raw.destroy();
			raw.once("finish", () => raw.destroy());
			raw.end();
		});
	};

	// A constructor, not a class: Node's own https calls it on its object (lib/https.js).
	const Server: any = function (this: any, options?: any, listener?: any): any {
		if (!(this instanceof Server)) return new Server(options, listener);
		if (typeof options === "function") {
			listener = options;
			options = {};
		}
		net.Server.call(this, { allowHalfOpen: true });
		this._kwOpts = options ?? {};
		this._kwContext = host.createSecureContext(this._kwOpts);
		if (listener) this.on("secureConnection", listener);
		const emit = this.emit;
		const orig = (...a: any[]) => emit.apply(this, a);
		this.emit = (ev: string, ...a: any[]) => {
			if (ev === "connection" && !a[0]._tlsWrapped) {
				const raw = a[0];
				const o = this._kwOpts;
				const t = new host.TLSSocket(raw, { isServer: true, secureContext: this._kwContext, requestCert: o.requestCert, rejectUnauthorized: o.rejectUnauthorized, ...pickOpts(o) });
				(t as any)._tlsWrapped = true;
				(t as any)._server = raw._server;
				(t as any).server = this;
				raw.on("error", () => {});
				closeWith(t, raw);
				let secured = false;
				t.on("secure", () => {
					secured = true;
					orig("secureConnection", t);
				});
				// A failed handshake ends the connection, as Node's tls.Server does.
				t.on("error", (e: Error) => {
					orig("tlsClientError", e, t);
					if (!secured) t.destroy();
				});
				raw.once("end", () => {
					if (!secured) t.destroy();
				});
				return orig("connection", raw);
			}
			return orig(ev, ...a);
		};
	};
	Object.setPrototypeOf(Server.prototype, net.Server.prototype);
	Object.setPrototypeOf(Server, net.Server);
	Server.prototype.setSecureContext = function (this: any, options: any): void {
		this._kwContext = host.createSecureContext(options);
	};
	const pickOpts = (o: any) => {
		const r: any = {};
		for (const k of ["ca", "cert", "key", "ALPNProtocols", "minVersion", "maxVersion", "ciphers"]) if (o[k] !== undefined) r[k] = o[k];
		return r;
	};

	return {
		connect, createServer: (options?: any, listener?: any) => new Server(options, listener), Server,
		TLSSocket: host.TLSSocket, createSecureContext: host.createSecureContext, checkServerIdentity: host.checkServerIdentity,
		rootCertificates: host.rootCertificates, getCiphers: host.getCiphers, DEFAULT_ECDH_CURVE: host.DEFAULT_ECDH_CURVE,
		DEFAULT_MAX_VERSION: host.DEFAULT_MAX_VERSION, DEFAULT_MIN_VERSION: host.DEFAULT_MIN_VERSION, DEFAULT_CIPHERS: host.DEFAULT_CIPHERS,
		CLIENT_RENEG_LIMIT: host.CLIENT_RENEG_LIMIT, CLIENT_RENEG_WINDOW: host.CLIENT_RENEG_WINDOW, getCACertificates: (host as any).getCACertificates,
	};
}
