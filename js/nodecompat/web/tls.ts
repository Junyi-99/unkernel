// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// node:tls for a browser's engine: each connection is a kwtls process in the
// guest (kwtls.zig), which does the TLS and carries the plain bytes on its
// stdin and stdout. Clients only: no servers, no client certificates, no
// ALPN, no sessions. A program's own `ca` is trusted instead of the store.

import { DIGESTS } from "./hash.ts";

export interface GuestTlsDeps {
	/** The helper's bytes. */
	helper(): Uint8Array | undefined;
	fs: any;
	spawn(file: string, args: string[], options: object): any;
	Duplex: any;
	isIP(host: string): number;
	env(): Record<string, string | undefined>;
}

const err = (code: string, message: string) => Object.assign(new Error(message), { code });
const unsupported = (what: string) => (): never => {
	throw err("ERR_UNSUPPORTED_OPERATION", `nodecompat: ${what} is not available in the browser`);
};

/** kwtls's error names as Node's codes. */
const CODES: Record<string, [code: string, message: string]> = {
	CertificateExpired: ["CERT_HAS_EXPIRED", "certificate has expired"],
	CertificateNotYetValid: ["CERT_NOT_YET_VALID", "certificate is not yet valid"],
	CertificateHostMismatch: ["ERR_TLS_CERT_ALTNAME_INVALID", "Hostname/IP does not match certificate's altnames"],
	CertificateIssuerNotFound: ["UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "unable to get local issuer certificate"],
	ConnectionRefused: ["ECONNREFUSED", "connect ECONNREFUSED"],
	ConnectionResetByPeer: ["ECONNRESET", "read ECONNRESET"],
	UnknownHostName: ["ENOTFOUND", "getaddrinfo ENOTFOUND"],
	NameServerFailure: ["EAI_AGAIN", "getaddrinfo EAI_AGAIN"],
};

export function createGuestTls(d: GuestTlsDeps) {
	let path: string | undefined;
	/** Where the helper is in the guest, written there the first time: in the user's own cache, which no other user can change. */
	function helper(): string {
		if (path) return path;
		const bytes = d.helper();
		if (!bytes) throw err("ERR_UNSUPPORTED_OPERATION", "nodecompat: TLS is not available: the page was built without kwtls");
		return (path = cached("kwtls", "", bytes, 0o755));
	}
	/** A file of these bytes in the user's cache, named by their hash. */
	function cached(prefix: string, suffix: string, bytes: Uint8Array, mode: number): string {
		const dir = `${d.env().HOME || "/root"}/.cache/unkernel`;
		const name = Array.from(DIGESTS.sha256!.run(bytes).subarray(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
		const file = `${dir}/${prefix}-${name}${suffix}`;
		if (!d.fs.existsSync(file)) {
			d.fs.mkdirSync(dir, { recursive: true });
			const temp = `${file}.${Math.random().toString(36).slice(2)}`;
			d.fs.writeFileSync(temp, bytes, { mode });
			d.fs.renameSync(temp, file);
		}
		return file;
	}
	/** The file of a `ca` option (a PEM, or a list of them), written once for each list. */
	const caFiles = new WeakMap<object, string>();
	function caFile(ca: unknown): string {
		const known = typeof ca === "object" && ca ? caFiles.get(ca) : undefined;
		if (known) return known;
		const pem = (Array.isArray(ca) ? ca : [ca]).map((c) => (typeof c === "string" ? c : new TextDecoder().decode(c))).join("\n");
		const file = cached("ca", ".pem", new TextEncoder().encode(pem + "\n"), 0o644);
		if (typeof ca === "object" && ca) caFiles.set(ca, file);
		return file;
	}

	class TLSSocket extends d.Duplex {
		connecting = true;
		encrypted = true;
		authorized = false;
		authorizationError: string | null = null;
		alpnProtocol = false;
		servername: string;
		remoteAddress: string;
		remotePort: number;
		timeout = 0;
		#child: any;
		#timer: any;
		#refed = true;

		constructor(options: any) {
			super({ allowHalfOpen: options.allowHalfOpen ?? false });
			const host = options.host || "localhost";
			const port = Number(options.port ?? 443);
			this.servername = options.servername || (d.isIP(host) ? "" : host);
			this.remoteAddress = host;
			this.remotePort = port;
			const verify = (options.rejectUnauthorized ?? d.env().NODE_TLS_REJECT_UNAUTHORIZED !== "0") !== false;
			if (options.socket) throw err("ERR_UNSUPPORTED_OPERATION", "nodecompat: TLS over a socket of the program's is not available in the browser");
			if (options.cert || options.key || options.pfx) throw err("ERR_UNSUPPORTED_OPERATION", "nodecompat: client certificates (cert, key, pfx) are not available in the browser");

			const child = (this.#child = d.spawn(helper(), [host, String(port), this.servername || host, verify ? "verify" : "insecure", ...(verify && options.ca ? [caFile(options.ca)] : [])], { stdio: ["pipe", "pipe", "pipe"] }));
			let status = "";
			child.stderr.on("data", (chunk: any) => {
				status += chunk;
				if (this.connecting && status.startsWith("OK\n")) {
					this.connecting = false;
					this.authorized = verify;
					this.emit("connect");
					this.emit("secureConnect");
					this.emit("ready");
				}
				const failed = /^ERR (\w+)$/m.exec(status);
				if (failed && !this.destroyed) {
					const [code, message] = CODES[failed[1]!] ?? [`ERR_SSL_${failed[1]!.replace(/(?<=[a-z])(?=[A-Z])/g, "_").toUpperCase()}`, `TLS failed: ${failed[1]}`];
					this.destroy(err(code, `${message} (${host}:${port})`));
				}
			});
			child.stdout.on("data", (chunk: any) => {
				this.#active();
				if (!this.push(chunk)) child.stdout.pause();
			});
			child.stdout.on("end", () => this.push(null));
			child.stdin.on("error", () => {});
			child.on("error", (e: Error) => this.destroy(e));
			child.on("close", () => {
				if (this.connecting && !this.destroyed) this.destroy(err("ECONNRESET", "Client network socket disconnected before secure TLS connection was established"));
			});
			if (options.timeout) this.setTimeout(options.timeout);
		}
		_read(): void {
			this.#child.stdout.resume();
		}
		_write(chunk: unknown, _encoding: string, done: (e?: Error | null) => void): void {
			this.#active();
			this.#child.stdin.write(chunk, done);
		}
		_final(done: () => void): void {
			// After the handshake: a close_notify sent at once would be taken for giving up.
			const end = () => {
				this.#child.stdin.end();
				done();
			};
			if (this.connecting) this.once("secureConnect", end);
			else end();
		}
		_destroy(error: Error | null, done: (e: Error | null) => void): void {
			clearTimeout(this.#timer);
			this.connecting = false;
			this.#child.kill();
			done(error);
		}
		#active(): void {
			if (this.timeout) this.setTimeout(this.timeout);
		}
		setTimeout(ms: number, listener?: () => void): this {
			clearTimeout(this.#timer);
			this.timeout = ms;
			if (listener) this.once("timeout", listener);
			if (ms) {
				this.#timer = setTimeout(() => this.emit("timeout"), ms);
				if (!this.#refed) this.#timer.unref();
			}
			return this;
		}
		setNoDelay(): this {
			return this;
		}
		setKeepAlive(): this {
			return this;
		}
		#hold(on: boolean): this {
			this.#refed = on;
			const how = on ? "ref" : "unref";
			for (const x of [this.#child, this.#child.stdin, this.#child.stdout, this.#child.stderr]) x[how]?.();
			this.#timer?.[how]();
			return this;
		}
		ref(): this {
			return this.#hold(true);
		}
		unref(): this {
			return this.#hold(false);
		}
		destroySoon(): void {
			if (this.writable) this.end();
			if (this.writableFinished) this.destroy();
			else this.once("finish", this.destroy);
		}
		getProtocol(): string {
			return "TLSv1.3";
		}
		address(): object {
			return {};
		}
	}

	function connect(...args: any[]): any {
		const done = typeof args[args.length - 1] === "function" ? args.pop() : undefined;
		let options: any;
		if (args[0] && typeof args[0] === "object") options = { ...args[0] };
		else options = { port: Number(args[0]), ...(typeof args[1] === "string" ? { host: args[1] } : args[1]), ...args[2] };
		const socket = new TLSSocket(options);
		if (done) socket.once("secureConnect", done);
		return socket;
	}

	let roots: string[] | undefined;
	/** The guest's CA store, which is what kwtls verifies against. */
	const systemRoots = (): string[] => {
		if (roots) return roots;
		let text = "";
		try {
			text = String(d.fs.readFileSync("/etc/ssl/certs/ca-certificates.crt", "utf8"));
		} catch { /* a guest without one: no roots */ }
		return (roots = text.match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g) ?? []);
	};

	return {
		connect, TLSSocket,
		createServer: unsupported("a TLS server"),
		Server: unsupported("a TLS server"),
		createSecureContext: unsupported("tls.createSecureContext"),
		checkServerIdentity: () => undefined,
		get rootCertificates(): string[] {
			return systemRoots();
		},
		getCACertificates: (type = "default"): string[] => (type === "extra" ? [] : systemRoots().slice()),
		DEFAULT_MIN_VERSION: "TLSv1.2", DEFAULT_MAX_VERSION: "TLSv1.3",
	};
}
