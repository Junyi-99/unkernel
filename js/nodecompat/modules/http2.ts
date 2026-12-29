// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// http2: Node's own lib/ on the guest (nodemods.ts). The protocol is the
// platform's native binding (nghttp2), which touches neither sockets nor
// files itself: it reads and writes native streams. The guest's sockets and
// files are given to it as JSStreams, Node's native stream on JavaScript.

import { nativeCallback } from "../nativecalls.ts";
import type { ModuleDeps, ModuleSpec } from "../nodemods.ts";
import { netBinding } from "./net.ts";

export const http2: ModuleSpec = {
	names: ["http2"],
	compiled: /^(http2|internal\/http2\/.+)$/,
	native: true,
	binding(name, d, require, internalBinding) {
		if (name === "fs") return { ...d.guestFs?.binding, FileHandle: fileStream(d) };
		return name === "http2" ? http2Binding(d, require, netBinding(d, require, internalBinding)) : undefined;
	},
};

function http2Binding(d: ModuleDeps, require: (id: string) => any, net: ReturnType<typeof netBinding>) {
	const native = d.lib.internalBinding("http2") as any;
	// The callback of a stream's data, which core.js takes from here after this binding (its compat.js asks for it).
	const commons = require("internal/stream_base_commons");
	commons.onStreamRead = nativeCallback(d.lib, commons.onStreamRead);
	return {
		...native,
		setCallbackFunctions: (...callbacks: Function[]) => native.setCallbackFunctions(...callbacks.map((f) => nativeCallback(d.lib, f))),
		Http2Session: class Http2Session extends native.Http2Session {
			consume(handle: any): void {
				super.consume(handle instanceof net.LibuvStreamWrap ? net.nativeStream(handle, () => handle.onread?.()) : handle);
			}
		},
	};
}

/** The FileHandle core.js pipes a file from (respondWithFile, respondWithFD): a native stream that reads the guest's file. */
function fileStream(d: ModuleDeps) {
	const { JSStream } = d.lib.internalBinding("js_stream") as any;
	const { kReadBytesOrError, streamBaseState } = d.lib.internalBinding("stream_wrap") as any;
	const fs = d.builtin("fs");
	const CHUNK = 64 * 1024;
	// Those with a file open, and with them their pipes and HTTP/2 streams: the garbage collector must not
	// take a pipe apart, which calls the source, and a JSStream is called in JavaScript.
	const inUse = new Set<object>();

	return class FileHandle extends JSStream {
		fd: number;
		#at: number;
		#left: number;
		#reading = false;
		#again = false;
		#stream: any;

		/** As the native one: from the file's position if offset is negative, to its end if length is. */
		constructor(fd: number, offset = -1, length = -1) {
			super();
			this.fd = fd;
			this.#at = offset;
			this.#left = length < 0 ? Infinity : length;
			inUse.add(this);
		}
		/**
		 * One read: a StreamPipe asks again when it has written it. There is no onreadstop: native code would
		 * call it while it takes the pipe apart, and nothing may run then.
		 */
		onreadstart(): number {
			this.#again = this.#reading;
			if (this.#reading) return 0;
			if (!this.#left) {
				this.emitEOF();
				return 0;
			}
			this.#reading = true;
			const buffer = Buffer.allocUnsafe(Math.min(CHUNK, this.#left));
			fs.read(this.fd, buffer, 0, buffer.length, this.#at < 0 ? null : this.#at, (err: any, n: number) => {
				if (this.fd < 0) return;
				if (err) {
					// A JSStream cannot pass an error on: tell the reader as the native one would.
					streamBaseState[kReadBytesOrError] = err.errno;
					return void this.onread();
				}
				if (!n) return void this.emitEOF();
				if (this.#at >= 0) this.#at += n;
				this.#left -= n;
				this.readBuffer(buffer.subarray(0, n));
				this.#reading = false;
				if (this.#again && this.fd >= 0) this.onreadstart();
			});
			return 0;
		}
		/** The Http2Stream, set by core.js. Some that are cancelled leave the pipe to the garbage collector: see inUse. */
		set stream(stream: any) {
			this.#stream = stream;
			stream.once("close", () => { if (this.fd >= 0) this.pipeTarget?.unpipe(); });
		}
		get stream(): any {
			return this.#stream;
		}
		releaseFD(): number {
			const { fd } = this;
			this.fd = -1;
			inUse.delete(this);
			return fd;
		}
		close(): Promise<void> {
			const fd = this.releaseFD();
			return new Promise((resolve, reject) => fs.close(fd, (err: Error | null) => (err ? reject(err) : resolve())));
		}
	};
}
