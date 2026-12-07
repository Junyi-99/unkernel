// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Node's `http` and `https` on nodecompat's `net` (and `tls`), so they run
// in the guest's network: an HTTP/1.1 implementation of its own (the
// platform's `http` is built on the host's sockets and cannot be given
// others). Servers: keep-alive, chunked bodies both ways, `Expect:
// 100-continue`, upgrade/CONNECT, pipelined requests (answered in order,
// one at a time). Clients: Agent with keep-alive pooling and maxSockets,
// chunked, redirects not followed (as Node). Not here: HTTP/2, trailers
// of requests sent by a client, `insecureHTTPParser`, header-timeout
// limits, `OutgoingMessage` on sockets given by the program.

export interface HttpDeps {
	Buffer: typeof Buffer;
	EventEmitter: typeof import("node:events").EventEmitter;
	Readable: typeof import("node:stream").Readable;
	Writable: typeof import("node:stream").Writable;
	net: any;
	/** tls.connect / tls.createServer for https. */
	tls?: () => any;
	hostHttp: typeof import("node:http");
	URL: typeof URL;
}

const MAX_HEAD = 16 * 1024;
const NO_DUP = new Set(["age", "authorization", "content-length", "content-type", "etag", "expires", "from", "host", "if-modified-since", "if-unmodified-since", "last-modified", "location", "max-forwards", "proxy-authorization", "referer", "retry-after", "server", "user-agent"]);
const TOKEN = /^[\^_`a-zA-Z\-0-9!#$%&'*+.|~]+$/;
const BAD_VALUE = /[^\t\x20-\x7e\x80-\xff]/;

const err = (Ctor: ErrorConstructor, code: string, msg: string) => Object.assign(new Ctor(msg), { code });
const argType = (name: string, expected: string, v: unknown) => err(TypeError, "ERR_INVALID_ARG_TYPE", `The "${name}" argument must be ${expected}. Received ${v === null ? "null" : v === undefined ? "undefined" : typeof v === "object" ? `an instance of ${(v as object).constructor?.name ?? "Object"}` : `type ${typeof v} (${String(v)})`}`);

export function createHttp(d: HttpDeps) {
	const { Buffer: Buf, EventEmitter, Readable, Writable, net } = d;
	const METHODS = d.hostHttp.METHODS;
	const STATUS_CODES = d.hostHttp.STATUS_CODES;

	function validateName(name: unknown): string {
		if (typeof name !== "string" || !TOKEN.test(name)) throw err(TypeError, "ERR_INVALID_HTTP_TOKEN", `Header name must be a valid HTTP token ["${String(name)}"]`);
		return name;
	}
	function validateValue(name: string, value: unknown): void {
		if (value === undefined) throw err(TypeError, "ERR_HTTP_INVALID_HEADER_VALUE", `Invalid value "undefined" for header "${name}"`);
		const vs = Array.isArray(value) ? value : [value];
		for (const v of vs) if (BAD_VALUE.test(String(v))) throw err(TypeError, "ERR_INVALID_CHAR", `Invalid character in header content ["${name}"]`);
	}

	// -- parser ----------------------------------------------------------------
	interface Head {
		versionMajor: number; versionMinor: number;
		method?: string; url?: string;
		statusCode?: number; statusMessage?: string;
		rawHeaders: string[];
	}
	interface ParserCallbacks {
		/** Return "upgrade" to stop parsing (the rest of the input is handed to onUpgrade), "skip" if no body follows whatever the headers say. */
		onHead(h: Head): "upgrade" | "skip" | void;
		onBody(b: Uint8Array): void;
		/** Message complete; return false to hold the following input until resume(). */
		onEnd(trailers: string[]): boolean | void;
		onUpgrade(head: Uint8Array): void;
		onError(e: Error): void;
	}

	class Parser {
		#cb: ParserCallbacks;
		#req: boolean;
		#buf: Uint8Array = new Uint8Array(0);
		#mode: "head" | "len" | "chunk-size" | "chunk-data" | "chunk-end" | "trailers" | "close" | "upgrade" | "dead" = "head";
		#left = 0;
		#held = false;
		/** Responses to HEAD have no body; the client sets this before the head is parsed. */
		headMethod = false;
		constructor(kind: "request" | "response", cb: ParserCallbacks) {
			this.#req = kind === "request";
			this.#cb = cb;
		}
		get buffered(): number { return this.#buf.length; }
		push(chunk: Uint8Array): void {
			if (this.#mode === "dead" || this.#mode === "upgrade") return;
			if (this.#buf.length) {
				const n = new Uint8Array(this.#buf.length + chunk.length);
				n.set(this.#buf);
				n.set(chunk, this.#buf.length);
				this.#buf = n;
			} else this.#buf = chunk;
			if (!this.#held) this.#run();
		}
		resume(): void {
			this.#held = false;
			this.#run();
		}
		/** The input ended: a body that runs to the end of the stream is complete. Returns false on a truncated message. */
		eof(): boolean {
			if (this.#mode === "close") {
				this.#mode = "dead";
				this.#cb.onEnd([]);
				return true;
			}
			return this.#mode === "head" && this.#buf.length === 0;
		}
		get idle(): boolean { return this.#mode === "head"; }
		get held(): boolean { return this.#held; }
		#fail(msg: string, code = "HPE_INVALID_CONSTANT"): void {
			this.#mode = "dead";
			this.#cb.onError(Object.assign(new Error(`Parse Error: ${msg}`), { code, reason: msg, bytesParsed: 0 }));
		}
		#run(): void {
			for (;;) {
				const b = this.#buf;
				switch (this.#mode) {
					case "head": {
						if (!b.length) return;
						// Leading empty lines between messages are skipped.
						let s = 0;
						while (s < b.length && (b[s] === 13 || b[s] === 10)) s++;
						if (s) {
							this.#buf = b.subarray(s);
							continue;
						}
						const end = indexOfHead(b);
						if (end < 0) {
							if (b.length > MAX_HEAD) return this.#fail("Header overflow", "HPE_HEADER_OVERFLOW");
							return;
						}
						if (end > MAX_HEAD) return this.#fail("Header overflow", "HPE_HEADER_OVERFLOW");
						const text = Buf.from(b.buffer, b.byteOffset, end).toString("latin1");
						this.#buf = b.subarray(end + 4);
						if (!this.#head(text)) return;
						continue;
					}
					case "len": {
						if (!b.length) return;
						const n = Math.min(b.length, this.#left);
						this.#cb.onBody(b.subarray(0, n));
						this.#buf = b.subarray(n);
						this.#left -= n;
						if (this.#left === 0) {
							if (this.#done([])) return;
							continue;
						}
						return;
					}
					case "close":
						if (!b.length) return;
						this.#cb.onBody(b);
						this.#buf = new Uint8Array(0);
						return;
					case "chunk-size": {
						const i = indexOfCRLF(b, 0);
						if (i < 0) {
							if (b.length > 1024) return this.#fail("Invalid chunk size");
							return;
						}
						const line = Buf.from(b.buffer, b.byteOffset, i).toString("latin1");
						const hex = line.split(";")[0]!.trim();
						if (!/^[0-9a-fA-F]+$/.test(hex)) return this.#fail("Invalid character in chunk size", "HPE_INVALID_CHUNK_SIZE");
						this.#left = parseInt(hex, 16);
						this.#buf = b.subarray(i + 2);
						this.#mode = this.#left === 0 ? "trailers" : "chunk-data";
						continue;
					}
					case "chunk-data": {
						if (!b.length) return;
						const n = Math.min(b.length, this.#left);
						this.#cb.onBody(b.subarray(0, n));
						this.#buf = b.subarray(n);
						this.#left -= n;
						if (this.#left === 0) this.#mode = "chunk-end";
						continue;
					}
					case "chunk-end":
						if (b.length < 2) return;
						if (b[0] !== 13 || b[1] !== 10) return this.#fail("Expected LF after chunk data", "HPE_STRICT");
						this.#buf = b.subarray(2);
						this.#mode = "chunk-size";
						continue;
					case "trailers": {
						// A trailer section ends with an empty line.
						if (b.length >= 2 && b[0] === 13 && b[1] === 10) {
							this.#buf = b.subarray(2);
							if (this.#done([])) return;
							continue;
						}
						const end = indexOfHead(b);
						if (end < 0) {
							if (b.length > MAX_HEAD) return this.#fail("Header overflow", "HPE_HEADER_OVERFLOW");
							return;
						}
						const raw: string[] = [];
						for (const line of Buf.from(b.buffer, b.byteOffset, end).toString("latin1").split("\r\n")) {
							const c = line.indexOf(":");
							if (c > 0) raw.push(line.slice(0, c), line.slice(c + 1).trim());
						}
						this.#buf = b.subarray(end + 4);
						if (this.#done(raw)) return;
						continue;
					}
					default:
						return;
				}
			}
		}
		/** Message complete: true if parsing must stop (held, or dead). */
		#done(trailers: string[]): boolean {
			this.#mode = "head";
			const keep = this.#cb.onEnd(trailers);
			if (keep === false) {
				this.#held = true;
				return true;
			}
			return false;
		}
		/** Parses a head; false to stop. */
		#head(text: string): boolean {
			const lines = text.split("\r\n");
			const first = lines.shift()!;
			const h: Head = { versionMajor: 1, versionMinor: 1, rawHeaders: [] };
			if (this.#req) {
				const m = /^([A-Za-z]+) (\S+) HTTP\/(\d)\.(\d)$/.exec(first);
				if (!m) {
					this.#fail("Invalid method encountered", "HPE_INVALID_METHOD");
					return false;
				}
				h.method = m[1]!.toUpperCase();
				h.url = m[2];
				h.versionMajor = +m[3]!;
				h.versionMinor = +m[4]!;
			} else {
				const m = /^HTTP\/(\d)\.(\d) (\d{3})(?: (.*))?$/.exec(first);
				if (!m) {
					this.#fail("Expected HTTP/", "HPE_INVALID_CONSTANT");
					return false;
				}
				h.versionMajor = +m[1]!;
				h.versionMinor = +m[2]!;
				h.statusCode = +m[3]!;
				h.statusMessage = m[4] ?? "";
			}
			let hasLen = false, chunked = false, len = -1, upgrade = false, connUpgrade = false;
			for (const line of lines) {
				const c = line.indexOf(":");
				if (c <= 0) {
					this.#fail("Invalid header token", "HPE_INVALID_HEADER_TOKEN");
					return false;
				}
				const name = line.slice(0, c);
				const value = line.slice(c + 1).trim();
				h.rawHeaders.push(name, value);
				const ln = name.toLowerCase();
				if (ln === "content-length") {
					if (!/^\d+$/.test(value) || (hasLen && len !== +value)) {
						this.#fail("Invalid character in Content-Length", "HPE_INVALID_CONTENT_LENGTH");
						return false;
					}
					hasLen = true;
					len = +value;
				} else if (ln === "transfer-encoding") chunked = /(^|,)\s*chunked\s*$/i.test(value);
				else if (ln === "upgrade") upgrade = true;
				else if (ln === "connection" && /upgrade/i.test(value)) connUpgrade = true;
			}
			const r = this.#cb.onHead(h);
			if (this.#mode === ("dead" as string)) return false;
			if (r === "upgrade" || (this.#req && h.method === "CONNECT") || (!this.#req && h.statusCode === 101)) {
				if (r === "upgrade" || (upgrade && connUpgrade) || h.method === "CONNECT" || h.statusCode === 101) {
					this.#mode = "upgrade";
					const rest = this.#buf;
					this.#buf = new Uint8Array(0);
					this.#cb.onUpgrade(rest);
					return false;
				}
			}
			let noBody = r === "skip";
			if (!this.#req) {
				const sc = h.statusCode!;
				if (this.headMethod || (sc >= 100 && sc < 200) || sc === 204 || sc === 304) noBody = true;
			}
			if (noBody) {
				// 1xx: another head follows.
				return !this.#done([]);
			}
			if (chunked) this.#mode = "chunk-size";
			else if (hasLen) {
				if (len === 0) return !this.#done([]);
				this.#left = len;
				this.#mode = "len";
			} else if (this.#req) return !this.#done([]);
			else this.#mode = "close";
			return true;
		}
	}

	function indexOfHead(b: Uint8Array): number {
		for (let i = 0; i + 3 < b.length; i++) if (b[i] === 13 && b[i + 1] === 10 && b[i + 2] === 13 && b[i + 3] === 10) return i;
		return -1;
	}
	function indexOfCRLF(b: Uint8Array, from: number): number {
		for (let i = from; i + 1 < b.length; i++) if (b[i] === 13 && b[i + 1] === 10) return i;
		return -1;
	}

	// -- IncomingMessage -------------------------------------------------------------
	class IncomingMessage extends Readable {
		httpVersionMajor = 1;
		httpVersionMinor = 1;
		httpVersion = "1.1";
		complete = false;
		aborted = false;
		rawHeaders: string[] = [];
		rawTrailers: string[] = [];
		trailers: Record<string, string> = {};
		headers: Record<string, string | string[]> = {};
		url = "";
		method: string | null = null;
		statusCode: number | null = null;
		statusMessage: string | null = null;
		socket: any;
		upgrade = false;
		constructor(socket: any) {
			super({ highWaterMark: 64 * 1024 });
			this.socket = socket;
		}
		get connection(): any { return this.socket; }
		set connection(s: any) { this.socket = s; }
		get headersDistinct(): Record<string, string[]> {
			const o: Record<string, string[]> = {};
			for (let i = 0; i < this.rawHeaders.length; i += 2) (o[this.rawHeaders[i]!.toLowerCase()] ??= []).push(this.rawHeaders[i + 1]!);
			return o;
		}
		get trailersDistinct(): Record<string, string[]> {
			const o: Record<string, string[]> = {};
			for (let i = 0; i < this.rawTrailers.length; i += 2) (o[this.rawTrailers[i]!.toLowerCase()] ??= []).push(this.rawTrailers[i + 1]!);
			return o;
		}
		/** @internal */
		_addHeaders(raw: string[], into: Record<string, any>): void {
			for (let i = 0; i < raw.length; i += 2) {
				const k = raw[i]!.toLowerCase(), v = raw[i + 1]!;
				if (k === "set-cookie") (into[k] ??= []).push(v);
				else if (k in into) {
					if (!NO_DUP.has(k)) into[k] += (k === "cookie" ? "; " : ", ") + v;
				} else into[k] = v;
			}
		}
		setTimeout(ms: number, cb?: () => void): this {
			this.socket?.setTimeout(ms, cb);
			return this;
		}
		override _read(): void {
			(this as any)._onRead?.();
		}
		_onRead?: () => void;
		/** @internal discard the rest of the body */
		_dump(): void {
			if (!this.complete) this.resume();
		}
		override _destroy(e: Error | null, cb: (e?: Error | null) => void): void {
			if (!this.readableEnded || !this.complete) this.aborted = true;
			if (!this.complete && !e && this.aborted) e = Object.assign(new Error("aborted"), { code: "ECONNRESET" });
			cb(e && this.listenerCount("error") ? e : null);
		}
	}

	// -- OutgoingMessage ---------------------------------------------------------------
	let dateCache = "", dateAt = 0;
	const dateNow = () => {
		const t = Date.now();
		if (t - dateAt > 900) {
			dateCache = new Date(t).toUTCString();
			dateAt = t;
		}
		return dateCache;
	};

	class OutgoingMessage extends Writable {
		#headers = new Map<string, [string, string | string[]]>();
		_header: string | null = null;
		_headerSent = false;
		socket: any = null;
		chunkedEncoding = false;
		useChunkedEncodingByDefault = true;
		sendDate = false;
		shouldKeepAlive = true;
		finished = false;
		strictContentLength = false;
		_contentLength: number | null = null;
		_hasBody = true;
		_last = false;
		#bytes = 0;
		#corked = false;
		/** Output before the socket is known (client requests). */
		_pending: Array<[Uint8Array, (() => void) | undefined]> = [];
		_trailers: string | null = null;

		constructor() {
			super({ decodeStrings: false, highWaterMark: 16 * 1024, autoDestroy: false, emitClose: false });
		}
		_closeEmitted = false;
		_emitClose(): void {
			if (this._closeEmitted) return;
			this._closeEmitted = true;
			process.nextTick(() => this.emit("close"));
		}
		get connection(): any { return this.socket; }
		set connection(s: any) { this.socket = s; }
		get headersSent(): boolean { return !!this._header; }
		get writableFinished2(): boolean { return this.writableFinished; }
		get _headers(): Record<string, any> { return this.getHeaders(); }

		setHeader(name: string, value: number | string | readonly string[]): this {
			if (this._header) throw err(Error, "ERR_HTTP_HEADERS_SENT", "Cannot set headers after they are sent to the client");
			validateName(name);
			validateValue(name, value);
			this.#headers.set(name.toLowerCase(), [name, Array.isArray(value) ? value.map(String) : String(value)]);
			return this;
		}
		appendHeader(name: string, value: string | readonly string[]): this {
			if (this._header) throw err(Error, "ERR_HTTP_HEADERS_SENT", "Cannot set headers after they are sent to the client");
			validateName(name);
			validateValue(name, value);
			const k = name.toLowerCase();
			const cur = this.#headers.get(k);
			const add = Array.isArray(value) ? value.map(String) : [String(value)];
			if (!cur) this.#headers.set(k, [name, add.length === 1 ? add[0]! : add]);
			else this.#headers.set(k, [cur[0], [...(Array.isArray(cur[1]) ? cur[1] : [cur[1]]), ...add]]);
			return this;
		}
		getHeader(name: string): string | string[] | number | undefined {
			const h = this.#headers.get(String(name).toLowerCase())?.[1];
			if (h !== undefined && /^content-length$/i.test(name) && typeof h === "string" && /^\d+$/.test(h)) return Number(h);
			return h;
		}
		getHeaders(): Record<string, any> {
			const o: Record<string, any> = Object.create(null);
			for (const [k, [, v]] of this.#headers) o[k] = k === "content-length" && typeof v === "string" && /^\d+$/.test(v) ? Number(v) : v;
			return o;
		}
		getRawHeaderNames(): string[] { return [...this.#headers.values()].map((x) => x[0]); }
		getHeaderNames(): string[] { return [...this.#headers.keys()]; }
		hasHeader(name: string): boolean { return this.#headers.has(String(name).toLowerCase()); }
		removeHeader(name: string): void {
			if (this._header) throw err(Error, "ERR_HTTP_HEADERS_SENT", "Cannot remove headers after they are sent to the client");
			this.#headers.delete(String(name).toLowerCase());
		}
		flushHeaders(): void {
			if (!this._header) this._implicitHeader();
			this._flushHeaderOnly();
		}
		setTimeout(ms: number, cb?: () => void): this {
			if (cb) this.once("timeout", cb);
			if (this.socket) this.socket.setTimeout(ms);
			return this;
		}
		addTrailers(h: Record<string, string> | Array<[string, string]>): void {
			let s = "";
			for (const [k, v] of Array.isArray(h) ? h : Object.entries(h)) s += `${k}: ${v}\r\n`;
			this._trailers = s;
		}
		_implicitHeader(): void {
			throw err(Error, "ERR_METHOD_NOT_IMPLEMENTED", "The _implicitHeader() method is not implemented");
		}
		/** The first line (request or status line); set by the subclasses. */
		_firstLine(): string { return ""; }

		/** @internal Builds the header text once: framing headers decided here. */
		_buildHeader(statusCode: number | undefined, noBody: boolean, extra?: Array<[string, string]>): void {
			let out = this._firstLine();
			const hs = this.#headers;
			const has = (k: string) => hs.has(k);
			if (extra) for (const [k, v] of extra) if (!has(k.toLowerCase())) hs.set(k.toLowerCase(), [k, v]);
			let hasLen = has("content-length"), hasTE = has("transfer-encoding");
			const conn = hs.get("connection")?.[1];
			if (conn !== undefined) {
				const c = String(conn).toLowerCase();
				if (c.includes("close")) this._last = true;
				else if (c.includes("keep-alive")) this._last = false;
			}
			if (hasTE && /chunked/i.test(String(hs.get("transfer-encoding")![1]))) this.chunkedEncoding = true;
			if (!hasLen && !hasTE) {
				if (noBody || !this._hasBody) {
					if (this._wantsLengthForEmpty()) hs.set("content-length", ["Content-Length", "0"]);
				} else if (this.useChunkedEncodingByDefault && this._canChunk) {
					hs.set("transfer-encoding", ["Transfer-Encoding", "chunked"]);
					this.chunkedEncoding = true;
					hasTE = true;
				} else this._last = true;
			}
			hasLen = has("content-length");
			if (hasLen) this._contentLength = Number(hs.get("content-length")![1]);
			if (!has("connection")) hs.set("connection", ["Connection", this._last || !this.shouldKeepAlive ? "close" : "keep-alive"]);
			if (this.sendDate && !has("date")) hs.set("date", ["Date", dateNow()]);
			for (const [, [k, v]] of hs) {
				if (Array.isArray(v)) for (const x of v) out += `${k}: ${x}\r\n`;
				else out += `${k}: ${v}\r\n`;
			}
			void statusCode;
			this._header = out + "\r\n";
		}
		_canChunk = true;
		_wantsLengthForEmpty(): boolean { return false; }

		_flushHeaderOnly(): void {
			if (this._headerSent) return;
			this._headerSent = true;
			this._out(Buf.from(this._header!, "latin1"));
		}
		/** @internal data to the socket, or held until there is one */
		_out(b: Uint8Array, cb?: () => void): void {
			if (this.socket) {
				if (!this.#corked) {
					this.#corked = true;
					this.socket.cork();
					process.nextTick(() => {
						this.#corked = false;
						this.socket?.uncork();
					});
				}
				this.socket.write(b, cb);
			} else this._pending.push([b, cb]);
		}
		/** @internal */
		_assign(socket: any): void {
			this.socket = socket;
			const p = this._pending;
			this._pending = [];
			for (const [b, cb] of p) this._out(b, cb);
		}

		override _write(chunk: Uint8Array | string, enc: BufferEncoding, cb: (e?: Error | null) => void): void {
			const data = typeof chunk === "string" ? Buf.from(chunk, enc) : chunk;
			if (!this._header) this._implicitHeader();
			if (!this._hasBody) return void cb();
			this.#bytes += data.length;
			if (this._contentLength !== null && this.strictContentLength && this.#bytes > this._contentLength) return void cb(err(Error, "ERR_HTTP_CONTENT_LENGTH_MISMATCH", `Response body's content-length of ${this.#bytes} byte(s) does not match the content-length of ${this._contentLength} byte(s) set in header`));
			const parts: Uint8Array[] = [];
			if (!this._headerSent) {
				this._headerSent = true;
				parts.push(Buf.from(this._header!, "latin1"));
			}
			if (this.chunkedEncoding) {
				if (data.length) parts.push(Buf.from(`${data.length.toString(16)}\r\n`), data, Buf.from("\r\n"));
			} else parts.push(data);
			this._out(parts.length === 1 ? parts[0]! : Buf.concat(parts), () => cb());
		}
		override _final(cb: (e?: Error | null) => void): void {
			if (!this._header) this._implicitHeader();
			const parts: Uint8Array[] = [];
			if (!this._headerSent) {
				this._headerSent = true;
				parts.push(Buf.from(this._header!, "latin1"));
			}
			if (this.chunkedEncoding && this._hasBody) parts.push(Buf.from(`0\r\n${this._trailers ?? ""}\r\n`));
			if (parts.length) this._out(parts.length === 1 ? parts[0]! : Buf.concat(parts), () => cb());
			else cb();
		}
		override end(chunk?: any, encoding?: any, cb?: any): this {
			if (typeof chunk === "function") {
				cb = chunk;
				chunk = undefined;
				encoding = undefined;
			} else if (typeof encoding === "function") {
				cb = encoding;
				encoding = undefined;
			}
			if (this.writableEnded) {
				if (cb) process.nextTick(cb);
				return this;
			}
			if (chunk !== undefined && chunk !== null && !this._header && !this.hasHeader("content-length") && !this.hasHeader("transfer-encoding") && this._canSetLength()) {
				this.setHeader("Content-Length", typeof chunk === "string" ? Buf.byteLength(chunk, encoding) : chunk.length);
			} else if (!this._header && (chunk === undefined || chunk === null) && !this.hasHeader("transfer-encoding") && !this.hasHeader("content-length") && this._canSetLength()) {
				this.setHeader("Content-Length", 0);
			}
			this.finished = true;
			if (cb) this.once("finish", cb);
			if (chunk !== undefined && chunk !== null) super.end(chunk, encoding);
			else super.end();
			return this;
		}
		_canSetLength(): boolean { return true; }
		override write(chunk: any, encoding?: any, cb?: any): boolean {
			if (typeof chunk !== "string" && !(chunk instanceof Uint8Array))
				throw argType("chunk", "of type string or an instance of Buffer, TypedArray, or DataView", chunk);
			if (this.writableEnded) {
				const e = err(Error, "ERR_STREAM_WRITE_AFTER_END", "write after end");
				if (typeof encoding === "function") cb = encoding;
				process.nextTick(() => {
					cb?.(e);
					this.emit("error", e);
				});
				return false;
			}
			return super.write(chunk, encoding, cb);
		}
		destroySocket(e?: Error): this {
			this.socket?.destroy(e);
			return this;
		}
		override _destroy(e: Error | null, cb: (e?: Error | null) => void): void {
			cb(e);
			this._emitClose();
		}
	}

	// -- ServerResponse ------------------------------------------------------------------
	class ServerResponse extends OutgoingMessage {
		statusCode = 200;
		statusMessage: string | undefined = undefined;
		req: IncomingMessage;
		override sendDate = true;
		constructor(req: IncomingMessage) {
			super();
			this.req = req;
			this._hasBody = req.method !== "HEAD";
			this._canChunk = req.httpVersionMajor === 1 && req.httpVersionMinor >= 1;
			if (req.method === "HEAD") this._hasBody = false;
			this.once("finish", () => this._emitClose());
			const conn = String(req.headers.connection ?? "").toLowerCase();
			this.shouldKeepAlive = req.httpVersionMajor === 1 && req.httpVersionMinor >= 1 ? !conn.includes("close") : conn.includes("keep-alive");
			if (!this.shouldKeepAlive) this._last = true;
		}
		override _firstLine(): string {
			return `HTTP/1.1 ${this.statusCode} ${this.statusMessage ?? STATUS_CODES[this.statusCode] ?? "unknown"}\r\n`;
		}
		override _canSetLength(): boolean {
			return this._hasBody && this.statusCode !== 204 && this.statusCode !== 304 && this.statusCode >= 200;
		}
		override _wantsLengthForEmpty(): boolean {
			return false;
		}
		override _implicitHeader(): void {
			this.writeHead(this.statusCode);
		}
		writeHead(statusCode: number, reason?: any, obj?: any): this {
			if (this._header) throw err(Error, "ERR_HTTP_HEADERS_SENT", "Cannot write headers after they are sent to the client");
			statusCode |= 0;
			if (statusCode < 100 || statusCode > 999) throw err(RangeError, "ERR_HTTP_INVALID_STATUS_CODE", `Invalid status code: ${statusCode}`);
			if (typeof reason === "string") this.statusMessage = reason;
			else {
				obj = reason;
				this.statusMessage ??= undefined;
			}
			this.statusCode = statusCode;
			if (obj) {
				if (Array.isArray(obj)) {
					if (obj.length && Array.isArray(obj[0])) for (const [k, v] of obj) this.appendHeader(k, v);
					else for (let i = 0; i < obj.length; i += 2) this.appendHeader(obj[i], obj[i + 1]);
				} else for (const k of Object.keys(obj)) this.setHeader(k, obj[k]);
			}
			if (statusCode === 204 || statusCode === 304 || (statusCode >= 100 && statusCode < 200)) {
				this._hasBody = false;
				if (statusCode !== 304) this.removeHeader("transfer-encoding");
			}
			if (this.req.method === "HEAD") this._hasBody = false;
			this._buildHeader(statusCode, !this._hasBody);
			return this;
		}
		writeContinue(cb?: () => void): void {
			this.socket?.write("HTTP/1.1 100 Continue\r\n\r\n", cb);
		}
		writeProcessing(cb?: () => void): void {
			this.socket?.write("HTTP/1.1 102 Processing\r\n\r\n", cb);
		}
		writeEarlyHints(hints: Record<string, string | string[]>, cb?: () => void): void {
			let s = "HTTP/1.1 103 Early Hints\r\n";
			for (const [k, v] of Object.entries(hints)) for (const x of Array.isArray(v) ? v : [v]) s += `${k.toLowerCase() === "link" ? "Link" : k}: ${x}\r\n`;
			this.socket?.write(s + "\r\n", cb);
		}
		assignSocket(socket: any): void {
			this._assign(socket);
		}
		detachSocket(): void {
			this.socket = null;
		}
	}

	// -- Server ------------------------------------------------------------------------------
	class Server extends net.Server {
		timeout = 0;
		keepAliveTimeout = 5000;
		keepAliveTimeoutBuffer = 1000;
		maxHeadersCount: number | null = null;
		headersTimeout = 60000;
		requestTimeout = 300000;
		maxRequestsPerSocket = 0;
		connectionsCheckingInterval = 30000;
		#IncomingMessage: typeof IncomingMessage;
		#ServerResponse: typeof ServerResponse;
		#idle = new Set<any>();
		#isHttps: boolean;

		constructor(options?: any, requestListener?: any, isHttps = false) {
			if (typeof options === "function") {
				requestListener = options;
				options = {};
			}
			options ??= {};
			super({ allowHalfOpen: true, ...(isHttps ? {} : {}), ...pick(options, ["pauseOnConnect", "noDelay", "keepAlive"]) });
			this.#isHttps = isHttps;
			this.#IncomingMessage = options.IncomingMessage ?? IncomingMessage;
			this.#ServerResponse = options.ServerResponse ?? ServerResponse;
			if (options.keepAliveTimeout !== undefined) this.keepAliveTimeout = options.keepAliveTimeout;
			if (options.connectionsCheckingInterval !== undefined) this.connectionsCheckingInterval = options.connectionsCheckingInterval;
			if (options.requestTimeout !== undefined) this.requestTimeout = options.requestTimeout;
			if (options.headersTimeout !== undefined) this.headersTimeout = options.headersTimeout;
			if (requestListener) this.on("request", requestListener);
			this.on("connection", (s: any) => this.#onConnection(s));
			void this.#isHttps;
		}
		setTimeout(ms?: number, cb?: () => void): this {
			this.timeout = ms ?? 0;
			if (cb) this.on("timeout", cb);
			return this;
		}
		closeIdleConnections(): void {
			for (const s of [...this.#idle]) s.destroy();
		}
		closeAllConnections(): void {
			for (const s of [...(this as any)._connections]) s.destroy();
		}
		close(cb?: any): this {
			super.close(cb);
			this.closeIdleConnections();
			return this;
		}

		#onConnection(socket: any): void {
			let req: IncomingMessage | null = null;
			let res: ServerResponse | null = null;
			let idleTimer: ReturnType<typeof setTimeout> | undefined;
			let reqDone = true, resDone = true;
			let requests = 0;
			let closing = false;
			const parser: Parser = new Parser("request", {
				onHead: (h) => {
					clearTimeout(idleTimer);
					this.#idle.delete(socket);
					requests++;
					reqDone = false;
					resDone = false;
					const r = new this.#IncomingMessage(socket);
					req = r;
					r.httpVersionMajor = h.versionMajor;
					r.httpVersionMinor = h.versionMinor;
					r.httpVersion = `${h.versionMajor}.${h.versionMinor}`;
					r.method = h.method!;
					r.url = h.url!;
					r.rawHeaders = h.rawHeaders;
					r._addHeaders(h.rawHeaders, r.headers);
					r._onRead = () => socket.resume();
					const upgrade = h.method === "CONNECT" ? "connect" : (/upgrade/i.test(String(r.headers.connection ?? "")) && r.headers.upgrade ? "upgrade" : null);
					if (upgrade && this.listenerCount(upgrade)) {
						r.upgrade = true;
						return "upgrade";
					}
					if (h.method === "CONNECT") {
						// Nobody handles it: refused, and the connection closed.
						socket.end("HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n");
						reqDone = resDone = true;
						return "upgrade";
					}
					const rs = new this.#ServerResponse(r);
					res = rs;
					rs.socket = socket;
					if (this.maxRequestsPerSocket && requests >= this.maxRequestsPerSocket) {
						rs.shouldKeepAlive = false;
						rs._last = true;
						rs.setHeader("Connection", "close");
					}
					const onResDone = () => {
						if (resDone) return;
						resDone = true;
						if (!reqDone) {
							// The handler did not read the whole body: discard it so the next request can follow.
							r.resume();
							socket.resume();
						}
						afterMessage();
					};
					rs.once("finish", onResDone);
					rs.once("close", () => {
						if (!resDone && !rs.writableFinished) {
							resDone = true;
							socket.destroy();
						}
					});
					if (String(r.headers.expect ?? "").toLowerCase() === "100-continue" && h.versionMinor >= 1) {
						if (this.listenerCount("checkContinue")) this.emit("checkContinue", r, rs);
						else {
							rs.writeContinue();
							this.emit("request", r, rs);
						}
					} else if (r.headers.expect !== undefined) {
						if (this.listenerCount("checkExpectation")) this.emit("checkExpectation", r, rs);
						else {
							rs.writeHead(417);
							rs.end();
						}
					} else this.emit("request", r, rs);
				},
				onBody: (b) => {
					if (!req) return;
					if (!req.push(Buf.from(b.buffer, b.byteOffset, b.length))) socket.pause();
				},
				onEnd: (trailers) => {
					if (!req) return;
					req.rawTrailers = trailers;
					req._addHeaders(trailers, req.trailers);
					req.complete = true;
					req.push(null);
					reqDone = true;
					if (!resDone) return false; // the next request waits for this response
					afterMessage();
					return undefined;
				},
				onUpgrade: (head) => {
					const r = req!;
					clearTimeout(idleTimer);
					this.#idle.delete(socket);
					if (!r.upgrade) return;
					socket.removeAllListeners("data");
					socket.removeAllListeners("end");
					this.emit(r.method === "CONNECT" ? "connect" : "upgrade", r, socket, Buf.from(head));
				},
				onError: (e) => {
					clearTimeout(idleTimer);
					if (this.listenerCount("clientError")) this.emit("clientError", e, socket);
					else if (socket.writable) {
						const code = (e as any).code === "HPE_HEADER_OVERFLOW" ? "431 Request Header Fields Too Large" : "400 Bad Request";
						socket.end(`HTTP/1.1 ${code}\r\nConnection: close\r\n\r\n`);
					} else socket.destroy(e);
				},
			});
			const afterMessage = () => {
				if (!reqDone || !resDone) return;
				const r = res!;
				if (r._last || !r.shouldKeepAlive || closing) {
					socket.end();
					return;
				}
				req = null;
				res = null;
				if (socket.destroyed) return;
				this.#idle.add(socket);
				if (this.keepAliveTimeout) {
					idleTimer = setTimeout(() => socket.destroy(), this.keepAliveTimeout);
					idleTimer.unref?.();
				}
				if (parser.held) parser.resume();
			};
			socket.on("data", (chunk: Uint8Array) => parser.push(chunk));
			socket.on("end", () => {
				closing = true;
				if (!parser.idle && req && !req.complete) req.destroy();
				if (reqDone && resDone) socket.end();
			});
			socket.on("close", () => {
				clearTimeout(idleTimer);
				this.#idle.delete(socket);
				if (req && !req.complete) req.destroy();
				const r = res;
				if (r && !r.writableFinished) r.destroy();
			});
			socket.on("error", () => {});
			socket.on("timeout", () => {
				if (!this.emit("timeout", socket)) socket.destroy();
			});
			if (this.timeout) socket.setTimeout(this.timeout);
			this.#idle.add(socket);
			if (this.keepAliveTimeout) {
				idleTimer = setTimeout(() => socket.destroy(), this.keepAliveTimeout + this.keepAliveTimeoutBuffer);
				idleTimer.unref?.();
			}
		}
	}
	function pick(o: any, keys: string[]) {
		const r: any = {};
		for (const k of keys) if (o[k] !== undefined) r[k] = o[k];
		return r;
	}

	// -- Agent -------------------------------------------------------------------------------
	class Agent extends EventEmitter {
		// Assigned in the constructor, as Node does, and not class fields: a subclass may define them as
		// accessors (agent-base's protocol), which a field would hide with a property of the instance.
		declare defaultPort: number;
		declare protocol: string;
		options: any;
		requests: Record<string, any[]> = Object.create(null);
		sockets: Record<string, any[]> = Object.create(null);
		freeSockets: Record<string, any[]> = Object.create(null);
		keepAliveMsecs: number;
		keepAlive: boolean;
		maxSockets: number;
		maxFreeSockets: number;
		maxTotalSockets: number;
		totalSocketCount = 0;
		scheduling: string;
		constructor(options: any = {}) {
			super();
			this.defaultPort = 80;
			this.protocol = "http:";
			this.options = { __proto__: null, ...options };
			if (this.options.noDelay === undefined) this.options.noDelay = true;
			this.keepAlive = !!options.keepAlive;
			this.keepAliveMsecs = options.keepAliveMsecs ?? 1000;
			this.maxSockets = options.maxSockets ?? Infinity;
			this.maxFreeSockets = options.maxFreeSockets ?? 256;
			this.maxTotalSockets = options.maxTotalSockets ?? Infinity;
			this.scheduling = options.scheduling ?? "lifo";
		}
		createConnection(options: any, cb?: any): any {
			return net.createConnection(options, cb);
		}
		getName(o: any = {}): string {
			let name = o.host || "localhost";
			name += ":";
			if (o.port) name += o.port;
			name += ":";
			if (o.localAddress) name += o.localAddress;
			if (o.family === 4 || o.family === 6) name += `:${o.family}`;
			if (o.socketPath) name += `:${o.socketPath}`;
			return name;
		}
		addRequest(req: ClientRequest, options: any): void {
			options = { ...this.options, ...options };
			if (options.socketPath) options.path = options.socketPath;
			options.servername ??= options.host && !net.isIP(options.host) ? options.host : undefined;
			const name = this.getName(options);
			const free = this.freeSockets[name];
			while (free?.length) {
				const s = this.scheduling === "fifo" ? free.shift() : free.pop();
				if (!free.length) delete this.freeSockets[name];
				if (s.destroyed || !s.writable || s.readableEnded) continue;
				(s.ref ?? (() => {})).call(s);
				this.#setup(s, req, name);
				return;
			}
			const count = (this.sockets[name]?.length ?? 0);
			if (count < this.maxSockets && this.totalSocketCount < this.maxTotalSockets) {
				this.#create(req, options, name);
				return;
			}
			(this.requests[name] ??= []).push(req);
			req._queued = { agent: this, name, options };
		}
		#create(req: ClientRequest, options: any, name: string): void {
			this.createSocket(req, options, (e: Error | null, s?: any) => {
				if (e) process.nextTick(() => req.emit("error", e));
				else this.#setup(s, req, name);
			});
		}
		// Node's method, and its way of calling createConnection(): agent-base (under npm's agents) overrides
		// this one to connect asynchronously, then calls it here for the bookkeeping.
		createSocket(req: ClientRequest, options: any, cb: (e: Error | null, s?: any) => void): void {
			options = { ...this.options, ...options };
			if (options.socketPath) options.path = options.socketPath;
			const name = this.getName(options);
			let done = false;
			const oncreate = (e: Error | null | undefined, s?: any): void => {
				if (done || (!e && !s)) return; // net's connect listener has no arguments: the socket was returned
				done = true;
				if (e) return cb(e);
				this.#adopt(s, options, name);
				cb(null, s);
			};
			try {
				const s = req._createConnection ? req._createConnection(options, oncreate) : this.createConnection(options, oncreate);
				if (s) oncreate(null, s);
			} catch (e) {
				oncreate(e as Error);
			}
		}
		#adopt(s: any, options: any, name: string): void {
			(this.sockets[name] ??= []).push(s);
			this.totalSocketCount++;
			s._httpAgentName = name;
			s._httpAgentOptions = options;
			let freed = false;
			const onClose = () => {
				if (freed) return;
				freed = true;
				this.#remove(s, name);
				this.emit("close", s);
			};
			s.on("close", onClose);
			s._agentFree = () => {
				// A request on this socket finished, the connection stays: pooled, or closed.
				const q = this.requests[name];
				if (q?.length && !s.destroyed) {
					const next = q.shift()!;
					if (!q.length) delete this.requests[name];
					next._queued = undefined;
					this.#setup(s, next, name);
					return;
				}
				if (!this.keepAlive || s.destroyed || !s.writable) {
					s.destroy();
					return;
				}
				const list = this.freeSockets[name] ??= [];
				if (list.length >= this.maxFreeSockets) {
					s.destroy();
					return;
				}
				// Out of the active list into the free pool; idle sockets do not hold the process.
				const act = this.sockets[name];
				const i = act?.indexOf(s) ?? -1;
				if (i >= 0) act!.splice(i, 1);
				if (act && !act.length) delete this.sockets[name];
				list.push(s);
				s.unref?.();
				if (this.options.timeout || this.options.agentTimeout) s.setTimeout(this.options.timeout);
				this.emit("free", s, options);
			};
		}
		#setup(s: any, req: ClientRequest, name: string): void {
			// Back from the free pool to the active list.
			const free = this.freeSockets[name];
			const i = free?.indexOf(s) ?? -1;
			if (i >= 0) {
				free!.splice(i, 1);
				if (!free!.length) delete this.freeSockets[name];
			}
			const act = (this.sockets[name] ??= []);
			if (!act.includes(s)) act.push(s);
			s.setTimeout(0);
			req.onSocket(s);
		}
		#remove(s: any, name: string): void {
			for (const tbl of [this.sockets, this.freeSockets]) {
				const l = tbl[name];
				const i = l?.indexOf(s) ?? -1;
				if (i >= 0) {
					l!.splice(i, 1);
					if (!l!.length) delete tbl[name];
					if (tbl === this.sockets) this.totalSocketCount--;
				}
			}
			if (this.freeSockets[name] === undefined) {
				// A slot freed up: the next waiting request.
				const q = this.requests[name];
				if (q?.length && (this.sockets[name]?.length ?? 0) < this.maxSockets) {
					const next = q.shift()!;
					if (!q.length) delete this.requests[name];
					const o = next._queued?.options;
					next._queued = undefined;
					this.#create(next, o, name);
				}
			}
		}
		destroy(): void {
			for (const tbl of [this.sockets, this.freeSockets]) for (const l of Object.values(tbl)) for (const s of [...l]) s.destroy();
		}
		keepSocketAlive(): boolean { return true; }
		reuseSocket(): void {}
	}

	// -- ClientRequest ---------------------------------------------------------------------------
	function urlToOptions(u: URL): any {
		const o: any = {
			protocol: u.protocol, hostname: u.hostname.startsWith("[") ? u.hostname.slice(1, -1) : u.hostname, hash: u.hash, search: u.search, pathname: u.pathname,
			path: `${u.pathname || ""}${u.search || ""}`, href: u.href,
		};
		if (u.port !== "") o.port = Number(u.port);
		if (u.username || u.password) o.auth = `${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`;
		return o;
	}

	class ClientRequest extends OutgoingMessage {
		method: string;
		path: string;
		host: string;
		protocol: string;
		agent: any;
		res: IncomingMessage | null = null;
		aborted = false;
		reusedSocket = false;
		maxHeadersCount: number | null = null;
		_queued: any;
		_createConnection: any;
		#responseDone = false;
		#timeout: number | undefined;
		#hadError = false;
		#upgradeHandled = false;

		constructor(input: any, options?: any, cb?: any) {
			super();
			if (typeof input === "string") input = urlToOptions(new d.URL(input));
			else if (input instanceof d.URL) input = urlToOptions(input);
			else {
				cb = options;
				options = input;
				input = null;
			}
			if (typeof options === "function") {
				cb = options;
				options = input ?? {};
			} else options = Object.assign(input ?? {}, options);
			const isHttps = options._defaultAgent === httpsAgentHolder.global || options._isHttps;
			const protocol = options.protocol || (isHttps ? "https:" : "http:");
			let agent = options.agent;
			const defaultAgent = options._defaultAgent ?? globalAgent;
			if (agent === false) agent = new defaultAgent.constructor();
			else if (agent === null || agent === undefined) {
				if (typeof options.createConnection !== "function") agent = defaultAgent;
			} else if (typeof agent.addRequest !== "function") throw argType("options.agent", "one of type Agent-like Object, undefined, or false", agent);
			this.agent = agent;
			const expected = agent?.protocol ?? defaultAgent.protocol;
			if (protocol !== expected) throw err(TypeError, "ERR_INVALID_PROTOCOL", `Protocol "${protocol}" not supported. Expected "${expected}"`);
			const port = (options.port = options.port || options.defaultPort || agent?.defaultPort || (isHttps ? 443 : 80));
			const host = (this.host = options.hostname || options.host || "localhost");
			this.protocol = protocol;
			const method = options.method;
			if (method != null && typeof method !== "string") throw argType("options.method", "of type string", method);
			this.method = (method || "GET").toUpperCase();
			if (!TOKEN.test(this.method)) throw err(TypeError, "ERR_INVALID_HTTP_TOKEN", `Method must be a valid HTTP token ["${this.method}"]`);
			this.path = options.path || "/";
			if (/[^!-ÿ]/.test(this.path)) throw err(TypeError, "ERR_UNESCAPED_CHARACTERS", "Request path contains unescaped characters");
			if (cb) this.once("response", cb);
			this.useChunkedEncodingByDefault = !(this.method === "GET" || this.method === "HEAD" || this.method === "DELETE" || this.method === "OPTIONS" || this.method === "TRACE" || this.method === "CONNECT");
			this._hasBody = true;
			const headers = options.headers;
			if (Array.isArray(headers)) {
				if (headers.length && Array.isArray(headers[0])) for (const [k, v] of headers) this.appendHeader(k, v);
				else for (let i = 0; i < headers.length; i += 2) this.appendHeader(headers[i], headers[i + 1]);
			} else if (headers) for (const k of Object.keys(headers)) this.setHeader(k, headers[k]);
			if (host && !this.hasHeader("host") && options.setHost !== false) {
				let h = host;
				if (net.isIPv6(h)) h = `[${h}]`;
				this.setHeader("Host", port && +port !== (isHttps ? 443 : 80) ? `${h}:${port}` : h);
			}
			if (options.auth && !this.hasHeader("authorization")) this.setHeader("Authorization", `Basic ${Buf.from(options.auth).toString("base64")}`);
			const keepAlive = agent ? agent.keepAlive || agent.options?.keepAlive : false;
			this.shouldKeepAlive = !!keepAlive || (!agent && false);
			if (!agent) this.shouldKeepAlive = false;
			if (!this.hasHeader("connection") && !this.shouldKeepAlive) this._last = true;
			if (options.timeout !== undefined) this.#timeout = options.timeout;
			this._createConnection = options.createConnection;
			if (options.signal) {
				const sig = options.signal as AbortSignal;
				const onAbort = () => this.destroy(Object.assign(new Error("The operation was aborted"), { name: "AbortError", code: "ABORT_ERR", cause: sig.reason }));
				if (sig.aborted) process.nextTick(onAbort);
				else {
					sig.addEventListener("abort", onAbort, { once: true });
					this.once("close", () => sig.removeEventListener("abort", onAbort));
				}
			}
			const connOpts: any = { ...options, host, port, path: options.socketPath ? undefined : undefined };
			delete connOpts.path;
			if (options.socketPath) connOpts.path = options.socketPath;
			connOpts.host = net.isIPv6(host) ? host : host;
			if (options.lookup) connOpts.lookup = options.lookup;
			if (typeof options.createConnection === "function" && !agent) {
				const sock = options.createConnection(connOpts, () => {});
				process.nextTick(() => this.onSocket(sock));
			} else {
				// Asked right away, as Node does: an agent may still set headers here (npm's does), which it cannot
				// once end() has built them. The socket reaches the request a turn later (onSocket()).
				agent.addRequest(this, connOpts);
			}
		}
		override _firstLine(): string {
			return `${this.method} ${this.path} HTTP/1.1\r\n`;
		}
		override _implicitHeader(): void {
			this._buildHeader(undefined, false);
		}
		override _wantsLengthForEmpty(): boolean {
			return this.useChunkedEncodingByDefault;
		}
		override _canSetLength(): boolean {
			return this.method !== "CONNECT" && (this.useChunkedEncodingByDefault || this.writableLength > 0 || true);
		}
		override end(chunk?: any, encoding?: any, cb?: any): this {
			if (!this._header) {
				// A body-less GET goes out without framing headers.
				const noBody = (chunk === undefined || chunk === null || typeof chunk === "function") && !this.useChunkedEncodingByDefault;
				if (noBody && !this.hasHeader("content-length") && !this.hasHeader("transfer-encoding")) {
					this._hasBody = false;
					this._buildHeader(undefined, true);
					return super.end(typeof chunk === "function" ? chunk : undefined, encoding, cb);
				}
			}
			return super.end(chunk, encoding, cb);
		}
		override _write(chunk: Uint8Array | string, enc: BufferEncoding, cb: (e?: Error | null) => void): void {
			if (!this._header) this._implicitHeader();
			super._write(chunk, enc, cb);
		}
		setNoDelay(): void {}
		setSocketKeepAlive(): void {}
		abort(): void {
			if (this.aborted) return;
			this.aborted = true;
			process.nextTick(() => this.emit("abort"));
			this.destroy();
		}
		override setTimeout(ms: number, cb?: () => void): this {
			if (cb) this.once("timeout", cb);
			this.#timeout = ms;
			if (this.socket) this.socket.setTimeout(ms);
			return this;
		}
		onSocket(socket: any): void {
			process.nextTick(() => this.#onSocket(socket));
		}
		#onSocket(socket: any): void {
			if (this.destroyed) {
				socket._agentFree?.();
				return;
			}
			this.reusedSocket = socket._httpUsed === true;
			socket._httpUsed = true;
			this._assign(socket);
			const parser: Parser = new Parser("response", {
				onHead: (h) => {
					const res = new IncomingMessage(socket);
					res.httpVersionMajor = h.versionMajor;
					res.httpVersionMinor = h.versionMinor;
					res.httpVersion = `${h.versionMajor}.${h.versionMinor}`;
					res.statusCode = h.statusCode!;
					res.statusMessage = h.statusMessage!;
					res.rawHeaders = h.rawHeaders;
					res._addHeaders(h.rawHeaders, res.headers);
					res._onRead = () => socket.resume();
					const sc = h.statusCode!;
					if (sc === 100) {
						this.emit("continue");
						return "skip";
					}
					if (sc >= 100 && sc < 200 && sc !== 101) {
						this.emit("information", { httpVersion: res.httpVersion, httpVersionMajor: h.versionMajor, httpVersionMinor: h.versionMinor, statusCode: sc, statusMessage: h.statusMessage, headers: res.headers, rawHeaders: h.rawHeaders });
						return "skip";
					}
					this.res = res;
					if (sc === 101 || (this.method === "CONNECT" && sc >= 200 && sc < 300)) {
						if (this.listenerCount(this.method === "CONNECT" ? "connect" : "upgrade")) {
							this.#upgradeHandled = true;
							return "upgrade";
						}
					}
					const keep = this.shouldKeepAlive && h.versionMinor >= 1 && !/close/i.test(String(res.headers.connection ?? "")) && !this._last;
					const ka = h.versionMinor === 0 ? /keep-alive/i.test(String(res.headers.connection ?? "")) && this.shouldKeepAlive : keep;
					(res as any)._keepAlive = ka;
					res.once("end", () => this.#responseEnded(socket, ka));
					if (this.listenerCount("response")) this.emit("response", res);
					else res.resume();
					return undefined;
				},
				onBody: (b) => {
					const res = this.res;
					if (res && !res.push(Buf.from(b.buffer, b.byteOffset, b.length))) socket.pause();
				},
				onEnd: (trailers) => {
					const res = this.res;
					if (!res) return;
					res.rawTrailers = trailers;
					res._addHeaders(trailers, res.trailers);
					res.complete = true;
					this.#responseDone = true;
					res.push(null);
					res.read(0);
					return undefined;
				},
				onUpgrade: (head) => {
					socket.removeAllListeners("data");
					socket.removeAllListeners("end");
					socket.removeListener("close", onClose);
					clearSocket();
					this.emit(this.method === "CONNECT" ? "connect" : "upgrade", this.res, socket, Buf.from(head));
				},
				onError: (e) => {
					const er = Object.assign(e, { code: e.message.includes("Header overflow") ? "HPE_HEADER_OVERFLOW" : (e as any).code });
					this.#hadError = true;
					this.emit("error", er);
					socket.destroy();
				},
			});
			parser.headMethod = this.method === "HEAD";
			const onData = (c: Uint8Array) => parser.push(c);
			const onEnd = () => {
				// EOF: a body running to the end is done; anything else is cut short.
				if (parser.eof()) return;
				socket.destroy();
			};
			const onClose = () => {
				clearSocket();
				if (this.#responseDone || this.#hadError) {
					this.#finishClose();
					return;
				}
				this.#hadError = true;
				if (!this.res) {
					if (!this.destroyed || this.listenerCount("error")) this.emit("error", Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }));
				} else {
					this.res.destroy();
					this.res.emit("error", Object.assign(new Error("aborted"), { code: "ECONNRESET" }));
				}
				this.#finishClose();
			};
			const onTimeout = () => this.emit("timeout");
			const onError = (e: Error) => {
				if (this.#hadError) return;
				this.#hadError = true;
				this.emit("error", e);
			};
			const clearSocket = () => {
				socket.removeListener("data", onData);
				socket.removeListener("end", onEnd);
				socket.removeListener("timeout", onTimeout);
				socket.removeListener("error", onError);
				socket.removeListener("close", onClose);
			};
			(this as any)._clearSocket = clearSocket;
			socket.on("data", onData);
			socket.on("end", onEnd);
			socket.on("close", onClose);
			socket.on("timeout", onTimeout);
			socket.on("error", onError);
			if (this.#timeout) socket.setTimeout(this.#timeout);
			this.emit("socket", socket);
			if (!socket.connecting) {
				/* ready */
			}
			void this.#upgradeHandled;
		}
		#finishClose(): void {
			this._emitClose();
		}
		#responseEnded(socket: any, keepAlive: boolean): void {
			const done = () => {
				(this as any)._clearSocket?.();
				if (!keepAlive || socket.destroyed) {
					socket.destroy();
					this.#finishClose();
					return;
				}
				socket.resume();
				socket._httpUsed = true;
				this.#finishClose();
				if (socket._agentFree) socket._agentFree();
				else socket.destroy();
			};
			// The request side must be complete too before the socket is reused.
			if (this.writableFinished) done();
			else this.once("finish", done);
			socket.resume();
		}
		override _destroy(e: Error | null, cb: (e?: Error | null) => void): void {
			if (this.socket && !this.#responseDone) {
				if (!this.res && !e && !this.aborted) e = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
				(this as any)._clearSocket?.();
				const s = this.socket;
				s.destroy();
				if (this.res) this.res.destroy();
				if (e && !this.#hadError) {
					this.#hadError = true;
					process.nextTick(() => this.emit("error", e));
				}
				this.#finishClose();
				return cb(null);
			}
			if (!this.socket && this._queued) {
				const { agent, name } = this._queued;
				const q = agent.requests[name];
				const i = q?.indexOf(this) ?? -1;
				if (i >= 0) q.splice(i, 1);
			}
			if (e && !this.#hadError) {
				this.#hadError = true;
				process.nextTick(() => this.emit("error", e));
			}
			this.#finishClose();
			cb(null);
		}
	}
	// ClientRequest's response data must keep flowing even with no one writing: nothing to do here.

	const httpsAgentHolder: { global: any } = { global: null };
	const globalAgent = new Agent({ keepAlive: true, scheduling: "lifo", timeout: 5000 });

	function request(url: any, options?: any, cb?: any): ClientRequest {
		return new ClientRequest(url, options, cb);
	}
	function get(url: any, options?: any, cb?: any): ClientRequest {
		const r = request(url, options, cb);
		r.end();
		return r;
	}

	const http = {
		METHODS, STATUS_CODES, Agent, ClientRequest, IncomingMessage, OutgoingMessage, Server, ServerResponse,
		createServer: (options?: any, listener?: any) => new Server(options, listener),
		request, get, globalAgent,
		maxHeaderSize: MAX_HEAD,
		validateHeaderName: (n: string) => void validateName(n),
		validateHeaderValue: (n: string, v: unknown) => validateValue(n, v),
		setMaxIdleHTTPParsers: () => {},
		WebSocket: (globalThis as any).WebSocket, CloseEvent: (globalThis as any).CloseEvent, MessageEvent: (globalThis as any).MessageEvent,
	};

	// -- https ---------------------------------------------------------------------------------
	let https: any;
	const makeHttps = () => {
		const tls = d.tls!();
		class HttpsAgent extends Agent {
			constructor(options?: any) {
				super(options);
				this.defaultPort = 443;
				this.protocol = "https:";
				this.maxCachedSessions = this.options.maxCachedSessions ?? 100;
			}
			maxCachedSessions: number;
			override createConnection(options: any): any {
				return tls.connect({ ...options, port: options.port, host: options.host });
			}
			override getName(o: any = {}): string {
				return `${super.getName(o)}:${o.ca ? "ca" : ""}:${o.servername ?? ""}:${o.rejectUnauthorized === false ? "i" : ""}`;
			}
		}
		const gAgent = new HttpsAgent({ keepAlive: true, scheduling: "lifo", timeout: 5000 });
		httpsAgentHolder.global = gAgent;
		const httpsRequest = (url: any, options?: any, cb?: any) => {
			if (typeof options === "function") {
				cb = options;
				options = undefined;
			}
			if (typeof url === "string" || url instanceof d.URL) return new ClientRequest(url, { ...options, _defaultAgent: gAgent, _isHttps: true }, cb);
			return new ClientRequest({ ...url, _defaultAgent: gAgent, _isHttps: true }, cb);
		};
		class HttpsServer extends Server {
			constructor(options?: any, listener?: any) {
				if (typeof options === "function") {
					listener = options;
					options = {};
				}
				super({ ...options }, listener, true);
				const ctx = tls.createSecureContext(options ?? {});
				const orig = this.emit.bind(this);
				// A TLS layer on each accepted connection: http then runs on the decrypted stream.
				this.emit = ((ev: string, ...a: any[]) => {
					if (ev === "connection" && !(a[0] as any)._tlsWrapped) {
						const raw = a[0];
						const t = new tls.TLSSocket(raw, { isServer: true, secureContext: ctx, requestCert: options?.requestCert, rejectUnauthorized: options?.rejectUnauthorized, ALPNProtocols: undefined, ...pick(options ?? {}, ["ca", "cert", "key"]) });
						t._tlsWrapped = true;
						t._server = raw._server;
						t.on("error", (e: Error) => this.emit("tlsClientError", e, t));
						raw.on("error", () => {});
						return orig("connection", t);
					}
					return orig(ev, ...a);
				}) as any;
			}
		}
		https = {
			Agent: HttpsAgent, Server: HttpsServer, globalAgent: gAgent,
			createServer: (options?: any, listener?: any) => new HttpsServer(options, listener),
			request: asHttpsFrame(httpsRequest),
			get: asHttpsFrame((url: any, options?: any, cb?: any) => {
				const r = httpsRequest(url, options, cb);
				r.end();
				return r;
			}),
		};
		return https;
	};

	return { http, https: () => https ?? makeHttps() };
}

/**
 * Packages (agent-base, which npm's agents are built on) tell an https request from an http one by looking
 * for "node:https:" or "(https.js:" in the call stack, where a Node's https.request would be. So the
 * functions of our https module run under a frame of that name.
 */
function asHttpsFrame<F extends (...a: any[]) => any>(f: F): F {
	return new Function("f", `return function request(...a) { return f.apply(this, a); }\n//# sourceURL=node:https:request`)(f);
}
