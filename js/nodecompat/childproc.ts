// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Node's `child_process` against the guest: a child is a process of the
// guest (started by kwcmd, svc.ts), its stdio three streams over the
// kwcmd connection, spawnSync a blocking call. `fork` starts a nested
// guest `node` and gives it an IPC channel: a UNIX socket in the guest (the
// child connects to the path in NODE_UNKERNEL_IPC; JSON lines).

import { errnoError, i32, Pipe, Pump, signalName, signalNumber, SIGNALS, u32, EV, type ChanHandler, type Svc, type SpawnSpec } from "./svc.ts";

export interface ProcDeps {
	svc: Svc;
	/** The guest can give a child the descriptors the program holds (svc.ts SpawnSpec.fds). */
	spawnFds: boolean;
	hold(d: number): void;
	Buffer: typeof Buffer;
	EventEmitter: typeof import("node:events").EventEmitter;
	Readable: typeof import("node:stream").Readable;
	Writable: typeof import("node:stream").Writable;
	process: any;
	cwd(): string;
	util: typeof import("node:util");
	unlink(path: string): void;
	/** Write a guest file (input too big for a request goes through one). */
	writeFile(path: string, data: Uint8Array): void;
	/** net.ts's createServer, for fork's IPC. */
	net: () => any;
}

const argErr = (code: string, msg: string, C: ErrorConstructor = TypeError) => Object.assign(new C(msg), { code });

export function createChildProcess(d: ProcDeps) {
	const { svc, Buffer: Buf, EventEmitter, Readable, Writable } = d;
	const proc = d.process;

	type StdioKind = "pipe" | "ignore" | "inherit";

	function normStdio(stdio: unknown, dflt: StdioKind[] = ["pipe", "pipe", "pipe"]): { kinds: [number, number, number]; fds: Array<[number, number]>; ipc: boolean; names: StdioKind[] } {
		let arr: unknown[];
		if (stdio === undefined || stdio === null) arr = dflt;
		else if (typeof stdio === "string") arr = [stdio, stdio, stdio];
		else if (Array.isArray(stdio)) arr = stdio;
		else throw argErr("ERR_INVALID_ARG_VALUE", `The argument 'stdio' is invalid. Received ${String(stdio)}`);
		const kinds: number[] = [];
		const names: StdioKind[] = [];
		// Open files of the program for the child: its fds are the guest process's own.
		const fds: Array<[number, number]> = [];
		let ipc = false;
		for (let i = 0; i < Math.max(3, arr.length); i++) {
			let s = arr[i] as any;
			if (s === undefined || s === null) s = i < 3 ? dflt[i] : "ignore";
			let k: StdioKind;
			if (s === "pipe" || s === "overlapped") k = "pipe";
			else if (s === "ignore") k = "ignore";
			else if (s === "inherit") k = "inherit";
			else if (s === "ipc") {
				ipc = true;
				continue;
			} else {
				// A number, or what holds one: a FileHandle, an open fs stream, process.stdout.
				const fd = typeof s === "number" ? s : typeof s?.fd === "number" ? s.fd : undefined;
				if (fd === undefined || !Number.isInteger(fd) || fd < 0) throw argErr("ERR_INVALID_ARG_VALUE", `The argument 'stdio' is invalid. Received ${d.util.inspect(s)}`);
				k = "inherit";
				// The guest process's own 0 to 2 at their places need no word about it.
				if (fd !== i || i > 2) {
					if (!d.spawnFds) throw argErr("ERR_NOT_SUPPORTED", "child_process: giving a child a file descriptor needs a newer guest (kwcmd protocol version 4): update the base image and reboot");
					fds.push([i, fd]);
				}
			}
			if (i >= 3) {
				if (k === "pipe") throw argErr("ERR_NOT_SUPPORTED", "child_process: pipes beyond stdio 0 to 2 are not supported");
				if (k === "inherit" && !fds.some(([to]) => to === i)) throw argErr("ERR_NOT_SUPPORTED", "child_process: stdio beyond 0 to 2 takes a file descriptor or 'ignore'");
				continue;
			}
			names.push(k);
			kinds.push(k === "pipe" ? 1 : k === "ignore" ? 0 : 2);
		}
		return { kinds: kinds as [number, number, number], fds, ipc, names };
	}

	function normEnv(env: unknown): Record<string, string> {
		const out: Record<string, string> = {};
		const src = (env ?? proc.env) as Record<string, unknown>;
		for (const k of Object.keys(src)) if (src[k] !== undefined) out[k] = `${src[k]}`;
		return out;
	}

	function normOptions(file: unknown, args: unknown, options: unknown) {
		if (typeof file !== "string") throw argErr("ERR_INVALID_ARG_TYPE", `The "file" argument must be of type string. Received ${file === null ? "null" : typeof file}`);
		if (!file) throw argErr("ERR_INVALID_ARG_VALUE", "The argument 'file' cannot be empty. Received ''");
		let a: string[] = [];
		let o: any = {};
		if (Array.isArray(args)) {
			a = args.map(String);
			o = options ?? {};
		} else if (args !== undefined && args !== null && typeof args === "object") o = args;
		else if (args !== undefined && args !== null) throw argErr("ERR_INVALID_ARG_TYPE", `The "args" argument must be an instance of Array. Received ${typeof args}`);
		if (options && Array.isArray(args) === false && args !== undefined && args !== null) o = args;
		o = { ...(o as object) };
		// The guest's `node` is a host command found through PATH (kwcmd's link), not a file at execPath.
		let f = file === proc.execPath ? "node" : file;
		if (o.shell) {
			const cmd = [f, ...a].join(" ");
			f = typeof o.shell === "string" ? o.shell : "/bin/sh";
			a = ["-c", cmd];
			o.shellSpawn = true;
		}
		const argv0 = o.argv0 !== undefined ? String(o.argv0) : f;
		return { file: f, args: [argv0, ...(o.shellSpawn ? a : a)], spawnargs: o.shellSpawn ? [f, ...a] : [argv0, ...a], opts: o, argv0 };
	}

	// -- ChildProcess ----------------------------------------------------------
	class ChildProcess extends EventEmitter implements ChanHandler {
		pid: number | undefined = undefined;
		exitCode: number | null = null;
		signalCode: string | null = null;
		killed = false;
		connected = false;
		spawnfile = "";
		spawnargs: string[] = [];
		stdin: any = null;
		stdout: any = null;
		stderr: any = null;
		stdio: any[] = [null, null, null];
		channel: any = undefined;
		#id = 0;
		#pumps: Array<Pump | undefined> = [];
		#stdinPipe: Pipe | undefined;
		#closesNeeded = 1;
		#exited = false;
		#held = true;
		#ref = true;
		#freed = false;

		spawn(spec: SpawnSpec, names: StdioKind[], spawnfile: string, spawnargs: string[]): void {
			this.spawnfile = spawnfile;
			this.spawnargs = spawnargs;
			this.#id = svc.alloc(this);
			d.hold(1);
			const readable = (i: 1 | 2) => {
				const pump: Pump = new Pump(svc, this.#id, i, (data) => (data ? s.push(Buf.from(data.buffer, data.byteOffset, data.length)) : (s.push(null), s.read(0), false)));
				const s: any = new Readable({ highWaterMark: 64 * 1024, read: () => pump.want() });
				this.#pumps[i] = pump;
				this.#closesNeeded++;
				s.once("close", () => this.#maybeClose());
				return s;
			};
			if (names[0] === "pipe") {
				const pipe = new Pipe(svc, this.#id, 0);
				this.#stdinPipe = pipe;
				this.stdin = new Writable({
					write: (chunk: Uint8Array, _e, cb) => pipe.write(chunk, () => cb()),
					final: (cb) => {
						pipe.eof();
						cb();
					},
					destroy: (e, cb) => cb(e),
				});
			}
			if (names[1] === "pipe") this.stdout = readable(1);
			if (names[2] === "pipe") this.stderr = readable(2);
			this.stdio = [this.stdin, this.stdout, this.stderr];
			const r = svc.spawn(this.#id, spec);
			if (r.errno) {
				const err = errnoError(r.errno, `spawn ${this.spawnfile}`, {}, this.spawnfile);
				(err as any).spawnargs = this.spawnargs.slice(1);
				this.exitCode = -r.errno;
				this.#release();
				svc.forget(this.#id);
				// Node throws for a bad descriptor.
				if (r.errno === 9) throw errnoError(r.errno, "spawn");
				// Node: error first, then close with the negative errno.
				process.nextTick(() => {
					this.stdin?.destroy();
					for (const pump of this.#pumps) pump?.end();
					this.emit("error", err);
					this.#exited = true;
					this.#closeSoon(false);
				});
				return;
			}
			this.pid = r.pid;
			for (const pump of this.#pumps) pump?.want();
			process.nextTick(() => this.emit("spawn"));
		}

		event(kind: number, p: Uint8Array): void {
			switch (kind) {
				case EV.DATA:
					this.#pumps[p[0]!]?.data(p.subarray(1));
					break;
				case EV.EOF:
					this.#pumps[p[0]!]?.end();
					break;
				case EV.STREAMERR: {
					const st = p[0]!;
					const err = errnoError(i32(p, 1), "write");
					if (st === 0) {
						this.#stdinPipe?.broken();
						this.stdin?.destroy(err);
					} else {
						this.#pumps[st]?.end();
					}
					break;
				}
				case EV.WACK:
					this.#stdinPipe?.acked(u32(p));
					break;
				case EV.EXIT: {
					const how = p[0]!, val = i32(p, 1);
					this.#exited = true;
					if (how) this.signalCode = signalName(val);
					else this.exitCode = val;
					this.stdin?.destroy();
					// As Node's flushStdio(): what nobody reads is drained, or 'close' would wait for ever.
					for (const st of [this.stdout, this.stderr]) if (st && st.readable && !st.readableDidRead && st.listenerCount("data") + st.listenerCount("readable") === 0) st.resume();
					this.emit("exit", this.exitCode, this.signalCode);
					this.#maybeClose();
					break;
				}
			}
		}

		#maybeClose(): void {
			if (this.#exited && this.#pumps.every((p) => !p || p.ended) && this.#allClosed()) this.#closeSoon();
		}
		#allClosed(): boolean {
			return (!this.stdout || this.stdout.destroyed) && (!this.stderr || this.stderr.destroyed);
		}
		#closeSoon(free = true): void {
			if (this.#freed) return;
			this.#freed = true;
			this.#release();
			if (free) svc.free(this.#id);
			process.nextTick(() => {
				this.channel?.destroy?.();
				this.emit("close", this.exitCode, this.signalCode);
			});
		}
		#release(): void {
			if (this.#held && this.#ref) d.hold(-1);
			this.#held = false;
		}

		kill(sig?: number | string): boolean {
			const n = signalNumber(sig, 15);
			if (this.pid === undefined || this.#exited) return false;
			const e = svc.kill(this.pid, n);
			if (e) {
				if (e !== 3) this.emit("error", errnoError(e, "kill"));
				return false;
			}
			if (n !== 0) this.killed = true;
			return true;
		}
		ref(): void {
			if (!this.#ref && this.#held) d.hold(1);
			this.#ref = true;
		}
		unref(): void {
			if (this.#ref && this.#held) d.hold(-1);
			this.#ref = false;
		}
		[Symbol.dispose](): void {
			if (!this.killed) this.kill();
		}
		/** fork()'s IPC (set by fork). */
		send(message: unknown, handle?: unknown, _opts?: unknown, cb?: (e: Error | null) => void): boolean {
			void handle;
			if (typeof handle === "function") cb = handle as any;
			if (!this.channel) throw Object.assign(new Error("Channel closed"), { code: "ERR_IPC_CHANNEL_CLOSED" });
			return this.channel.send(message, cb);
		}
		disconnect(): void {
			this.channel?.disconnect();
		}
	}

	function setupSignalOption(child: ChildProcess, opts: any, kill: () => void): void {
		if (opts.signal) {
			const abort = () => {
				kill();
				child.emit("error", Object.assign(new Error("The operation was aborted"), { name: "AbortError", code: "ABORT_ERR", cause: opts.signal.reason }));
			};
			if (opts.signal.aborted) process.nextTick(abort);
			else {
				opts.signal.addEventListener("abort", abort, { once: true });
				child.once("exit", () => opts.signal.removeEventListener("abort", abort));
			}
		}
		if (opts.timeout > 0) {
			const t = setTimeout(() => {
				try {
					child.kill(opts.killSignal);
				} catch { /* ignored */ }
			}, opts.timeout);
			child.once("exit", () => clearTimeout(t));
			child.once("error", () => clearTimeout(t));
		}
	}

	function spawn(file: string, args?: unknown, options?: unknown): ChildProcess {
		const n = normOptions(file, args, options);
		const o = n.opts;
		if (o.timeout !== undefined && (typeof o.timeout !== "number" || o.timeout < 0)) throw argErr("ERR_OUT_OF_RANGE", `The value of "timeout" is out of range. It must be an unsigned integer. Received ${o.timeout}`, RangeError);
		const { kinds, fds, names, ipc } = normStdio(o.stdio);
		void ipc;
		const child = new ChildProcess();
		const env = normEnv(o.env);
		if (o.__ipcPath) env.NODE_UNKERNEL_IPC = o.__ipcPath;
		const spec: SpawnSpec = {
			file: n.file, args: n.args, env, cwd: o.cwd ? String(o.cwd instanceof URL ? o.cwd.pathname : o.cwd) : d.cwd(),
			detached: !!o.detached, uid: o.uid, gid: o.gid, stdio: kinds, fds,
		};
		if (!spec.cwd!.startsWith("/")) spec.cwd = d.cwd() + "/" + spec.cwd;
		child.spawn(spec, names, n.file, n.spawnargs);
		setupSignalOption(child, o, () => child.kill(o.killSignal));
		return child;
	}

	let ipcSeq = 0;
	// -- sync -------------------------------------------------------------------
	function spawnSync(file: string, args?: unknown, options?: unknown): any {
		const n = normOptions(file, args, options);
		const o = n.opts;
		const { kinds, fds } = normStdio(o.stdio);
		const input = o.input === undefined || o.input === null ? undefined : typeof o.input === "string" ? Buf.from(o.input, o.encoding && o.encoding !== "buffer" ? o.encoding : "utf8") : Buf.from(o.input.buffer ? new Uint8Array(o.input.buffer, o.input.byteOffset, o.input.byteLength) : o.input);
		if (input && kinds[0] === 1 && !input.length) { /* still a pipe: closed at once */ }
		const env = normEnv(o.env);
		// Input that does not fit a request becomes the child's stdin file.
		let inputFile: string | undefined;
		if (input && input.length > 32 * 1024 && kinds[0] === 1) {
			inputFile = `/tmp/.unkernel-stdin-${proc.pid}-${++ipcSeq}`;
			d.writeFile(inputFile, input);
		}
		let r: ReturnType<typeof svc.spawnSync>;
		try {
			r = svc.spawnSync(
				{ file: n.file, args: n.args, env, cwd: o.cwd ? String(o.cwd) : d.cwd(), detached: !!o.detached, uid: o.uid, gid: o.gid, stdio: kinds, fds },
				{ timeout: o.timeout > 0 ? o.timeout : 0, killSignal: signalNumber(o.killSignal, 15), maxBuffer: o.maxBuffer === Infinity ? 0 : o.maxBuffer ?? 1024 * 1024, input: inputFile ? undefined : input, inputFile },
			);
		} finally {
			if (inputFile) d.unlink(inputFile);
		}
		const enc = o.encoding && o.encoding !== "buffer" ? o.encoding : null;
		if (r.spawnErrno) {
			const err = errnoError(r.spawnErrno, `spawnSync ${n.file}`, {}, n.file) as any;
			err.spawnargs = n.spawnargs.slice(1);
			return { error: err, status: null, signal: null, output: null, pid: 0 };
		}
		const conv = (b: Uint8Array, piped: boolean) => (!piped ? null : enc ? Buf.from(b).toString(enc) : Buf.from(b));
		const so = conv(r.stdout, kinds[1] === 1), se = conv(r.stderr, kinds[2] === 1);
		const res: any = { pid: r.pid, output: [null, so, se], stdout: so, stderr: se, status: r.status, signal: r.signal };
		if (r.timedOut) res.error = errnoError(110, `spawnSync ${n.file}`, {}, n.file);
		else if (r.overflow) res.error = errnoError(105, `spawnSync ${n.file}`, {}, n.file);
		if (res.error) {
			res.error.path = n.file;
			res.error.spawnargs = n.spawnargs.slice(1);
		}
		return res;
	}

	function checkExecSyncError(ret: any, args: string[], cmd?: string): Error | undefined {
		let err: any;
		if (ret.error) {
			err = ret.error;
			Object.assign(err, ret);
		} else if (ret.status !== 0) {
			let msg = "Command failed: ";
			msg += cmd || args.join(" ");
			if (ret.stderr && ret.stderr.length > 0) msg += `\n${ret.stderr.toString()}`;
			err = Object.assign(new Error(msg), ret);
		}
		return err;
	}

	function execSync(command: string, options?: any): any {
		const o = { ...(options ?? {}), shell: options?.shell ?? true };
		const inheritErr = !options || options.stdio === undefined || options.stdio === null;
		if (inheritErr) o.stdio = ["pipe", "pipe", "pipe"];
		const ret = spawnSync(command, [], o);
		if (inheritErr && ret.stderr && ret.stderr.length) proc.stderr.write(ret.stderr);
		const err = checkExecSyncError(ret, [command], command);
		if (err) throw err;
		return ret.stdout;
	}
	function execFileSync(file: string, args?: unknown, options?: any): any {
		let o = options;
		let a = args;
		if (!Array.isArray(args)) {
			o = args;
			a = [];
		}
		o = { ...(o ?? {}) };
		const inheritErr = o.stdio === undefined || o.stdio === null;
		if (inheritErr) o.stdio = ["pipe", "pipe", "pipe"];
		const ret = spawnSync(file, a, o);
		if (inheritErr && ret.stderr && ret.stderr.length) proc.stderr.write(ret.stderr);
		const err = checkExecSyncError(ret, [file, ...(a as string[])]);
		if (err) throw err;
		return ret.stdout;
	}

	// -- exec / execFile ------------------------------------------------------------
	function execFile(file: string, args?: unknown, options?: unknown, callback?: unknown): ChildProcess {
		let a: string[] = [];
		let o: any = {};
		let cb: any;
		const rest = [args, options, callback];
		let i = 0;
		if (Array.isArray(rest[i])) a = rest[i++] as string[];
		if (rest[i] && typeof rest[i] === "object") o = rest[i++];
		if (typeof rest[i] === "function") cb = rest[i];
		o = { encoding: "utf8", timeout: 0, maxBuffer: 1024 * 1024, killSignal: "SIGTERM", shell: false, ...o };
		const child = spawn(file, a, { ...o, stdio: o.stdio ?? "pipe" });
		const outs: Uint8Array[] = [], errs: Uint8Array[] = [];
		let outLen = 0, errLen = 0, exited = false, killedByBuf = false;
		const encoding = o.encoding === "buffer" || !Buf.isEncoding(o.encoding) ? null : o.encoding;
		const cmd = [file, ...a].join(" ");
		const finish = (code: number | null, signal: string | null, spawnErr?: Error) => {
			if (exited) return;
			exited = true;
			const join = (parts: Uint8Array[]) => {
				const b = Buf.concat(parts);
				return encoding ? b.toString(encoding) : b;
			};
			const stdout = join(outs), stderr = join(errs);
			if (!cb) return;
			let err: any = null;
			if (spawnErr) err = spawnErr;
			else if (code === 0 && signal === null && !killedByBuf) err = null;
			else {
				err = new Error(`Command failed: ${cmd}\n${stderr}`);
				err.code = code ?? (child.spawnfile ? undefined : undefined);
				err.killed = child.killed || killedByBuf;
				err.signal = signal;
				if (code === null) err.code = undefined;
			}
			if (err) {
				err.cmd = cmd;
				if (killedByBuf) {
					err.code = "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
					err.message = "stdout maxBuffer length exceeded";
				}
			}
			cb(err, stdout, stderr);
		};
		const collect = (stream: any, arr: Uint8Array[], which: "out" | "err") => {
			if (!stream) return;
			stream.on("data", (c: Uint8Array) => {
				const len = (which === "out" ? (outLen += c.length) : (errLen += c.length));
				if (o.maxBuffer !== Infinity && len > o.maxBuffer && !killedByBuf) {
					killedByBuf = true;
					const keep = o.maxBuffer - (len - c.length);
					if (keep > 0) arr.push(c.subarray(0, keep));
					child.kill(o.killSignal);
					return;
				}
				if (!killedByBuf) arr.push(c);
			});
		};
		collect(child.stdout, outs, "out");
		collect(child.stderr, errs, "err");
		child.addListener("close", (code, signal) => finish(code, signal));
		child.addListener("error", (e) => finish(null, null, e));
		return child;
	}

	function exec(command: string, options?: unknown, callback?: unknown): ChildProcess {
		let o: any = options, cb = callback;
		if (typeof options === "function") {
			cb = options;
			o = undefined;
		}
		o = { ...(o ?? {}) };
		if (!o.shell) o.shell = true;
		return execFile(command, [], o, cb) as any;
	}

	const promisified = (fn: (...a: any[]) => ChildProcess) => (...args: any[]) => {
		let child!: ChildProcess;
		const p: any = new Promise((resolve, reject) => {
			child = fn(...args, (err: any, stdout: any, stderr: any) => {
				if (err) {
					err.stdout = stdout;
					err.stderr = stderr;
					reject(err);
				} else resolve({ stdout, stderr });
			});
		});
		p.child = child;
		return p;
	};
	(exec as any)[d.util.promisify.custom] = promisified(exec as any);
	(execFile as any)[d.util.promisify.custom] = promisified(execFile as any);

	// -- fork ----------------------------------------------------------------------------
	function fork(modulePath: string | URL, args?: unknown, options?: any): ChildProcess {
		let a: string[] = [];
		let o: any = {};
		if (Array.isArray(args)) {
			a = args.map(String);
			o = options ?? {};
		} else if (args && typeof args === "object") o = args;
		o = { ...o };
		const execArgv = o.execArgv ?? proc.execArgv;
		const stdio = o.stdio ?? (o.silent ? ["pipe", "pipe", "pipe", "ipc"] : ["inherit", "inherit", "inherit", "ipc"]);
		const execPath = o.execPath ?? "node";
		const ipcPath = `/tmp/.unkernel-ipc-${proc.pid}-${++ipcSeq}`;
		const net = d.net();
		const server = net.createServer();
		let child!: ChildProcess;
		server.on("connection", (sock: any) => {
			server.close();
			setupIpc(child, sock);
		});
		server.on("error", (e: Error) => child.emit("error", e));
		server.listen(ipcPath);
		server.unref();
		child = spawn(execPath, [...execArgv, typeof modulePath === "string" ? modulePath : modulePath.pathname, ...a], { ...o, stdio: Array.isArray(stdio) ? stdio.filter((s: unknown) => s !== "ipc") : stdio, __ipcPath: ipcPath });
		child.once("close", () => {
			server.close();
			svcUnlink(ipcPath);
		});
		return child;
	}
	const svcUnlink = (p: string) => d.unlink(p);

	/** Both ends: lines of JSON over a socket as an object with send/disconnect and 'message' events on `target`. */
	function setupIpc(target: any, sock: any): void {
		let buf = "";
		let closed = false;
		const chan: any = {
			send(msg: unknown, cb?: (e: Error | null) => void) {
				if (closed) {
					const e = Object.assign(new Error("Channel closed"), { code: "ERR_IPC_CHANNEL_CLOSED" });
					if (cb) process.nextTick(cb, e);
					else process.nextTick(() => target.emit("error", e));
					return false;
				}
				const ok = sock.write(`${JSON.stringify(msg)}\n`, cb ? () => cb(null) : undefined);
				return ok;
			},
			disconnect() {
				if (closed) return;
				sock.end();
			},
			destroy() {
				sock.destroy();
			},
			ref: () => sock.ref(),
			unref: () => sock.unref(),
		};
		target.channel = chan;
		target.connected = true;
		sock.setEncoding("utf8");
		sock.on("data", (s: string) => {
			buf += s;
			for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
				const line = buf.slice(0, i);
				buf = buf.slice(i + 1);
				if (!line) continue;
				let m: unknown;
				try {
					m = JSON.parse(line);
				} catch {
					continue;
				}
				process.nextTick(() => target.emit("message", m, undefined));
			}
		});
		sock.on("error", () => {});
		sock.on("close", () => {
			if (closed) return;
			closed = true;
			target.connected = false;
			target.emit("disconnect");
		});
	}

	/** In a forked child: process.send and friends over NODE_UNKERNEL_IPC. */
	function ipcChild(path: string): void {
		const net = d.net();
		const sock = net.connect(path);
		const queue: Array<[string, (e: Error | null) => void]> = [];
		let ready = false;
		const target = proc;
		sock.once("connect", () => {
			ready = true;
			for (const [line, cb] of queue.splice(0)) sock.write(line, cb ? () => cb(null) : undefined);
		});
		setupIpc(target, sock);
		const realSend = target.channel.send;
		target.channel.send = (msg: unknown, cb?: (e: Error | null) => void) => {
			if (ready) return realSend(msg, cb);
			queue.push([`${JSON.stringify(msg)}\n`, cb as any]);
			return true;
		};
		target.send = (msg: unknown, handle?: unknown, _opts?: unknown, cb?: (e: Error | null) => void) => {
			if (typeof handle === "function") cb = handle as any;
			return target.channel.send(msg, cb);
		};
		target.disconnect = () => target.channel.disconnect();
		sock.unref();
		const sync = () => (target.listenerCount("message") + target.listenerCount("disconnect") > 0 ? sock.ref() : sock.unref());
		target.on("newListener", (ev: string) => {
			if (ev === "message" || ev === "disconnect") process.nextTick(sync);
		});
		target.on("removeListener", (ev: string) => {
			if (ev === "message" || ev === "disconnect") process.nextTick(sync);
		});
	}

	/** process.kill(pid, sig). */
	function kill(pid: number, sig?: number | string): true {
		if (typeof pid !== "number" || !Number.isFinite(pid)) throw argErr("ERR_INVALID_ARG_TYPE", `The "pid" argument must be of type number. Received ${typeof pid === "string" ? `type string ('${pid}')` : typeof pid}`);
		const n = signalNumber(sig, 15);
		const e = svc.kill(pid, n);
		if (e) throw errnoError(e, "kill");
		return true;
	}

	const mod = { ChildProcess, spawn, exec, execFile, execSync, execFileSync, spawnSync, fork, _forkChild: ipcChild };
	void SIGNALS;
	return { module: mod, ipcChild, kill };
}
