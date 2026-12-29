// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// net, tls, dns, http, https and child_process: Node's own lib/ on the guest
// (nodemods.ts), with the guest's sockets, resolver and processes for what
// C++ does there (netbinding.ts, tlsbinding.ts, caresbinding.ts,
// childbinding.ts). They are one: a child's pipes, http's connections and
// TLS streams are sockets of the same net. The parser of http and the TLS
// engine are the platform's.

import { createCaresBinding } from "../caresbinding.ts";
import { createChildBinding } from "../childbinding.ts";
import { createNetBinding, type NetBinding } from "../netbinding.ts";
import type { ModuleDeps, ModuleSpec } from "../nodemods.ts";
import { createTlsBinding, createTlsCryptoBinding } from "../tlsbinding.ts";

const bindings = new WeakMap<ModuleDeps, NetBinding>();
/** The sockets' binding of a program, also for other modules that need native streams of them (nativeStream()). */
export function netBinding(d: ModuleDeps, require: (id: string) => any, internalBinding: (name: string) => any): NetBinding {
	let b = bindings.get(d);
	if (!b) bindings.set(d, (b = createNetBinding(d, require, internalBinding)));
	return b;
}

/** internalBinding 'http_parser': the platform's, on the guest's sockets, and with the program's --max-http-header-size where a server or client has no limit of its own. */
function createHttpBinding(d: ModuleDeps, guest: NetBinding): unknown {
	const { JSStream } = d.lib.internalBinding("js_stream") as any;
	const { TLSWrap } = d.lib.internalBinding("tls_wrap") as any;
	const native = d.lib.internalBinding("http_parser") as any;
	const limit = d.option("--max-http-header-size");
	class HTTPParser extends native.HTTPParser {
		initialize(type: number, resource: object, maxHeaderSize?: number, ...rest: unknown[]): void {
			super.initialize(type, resource, maxHeaderSize || limit, ...rest);
		}
		/** Read from a stream itself. (Node aborts, here with the machine, on what is not a native one.) */
		consume(handle: any): void {
			if (handle instanceof guest.LibuvStreamWrap) super.consume(guest.nativeStream(handle, () => handle.onread?.()));
			else if (handle instanceof JSStream || handle instanceof TLSWrap) super.consume(handle);
			else throw new TypeError("not a stream the HTTP parser can read");
		}
	}
	return { ...native, HTTPParser };
}

/** Sockets and servers in messages to other threads: what is under them is no object the platform can send, as Node's is, but a number of the guest's. */
function sendSockets(classes: any[], d: ModuleDeps): void {
	const { kTransfer, kTransferList, kDeserialize } = d.lib.require("internal/worker/js_transferable") as any;
	const { TCP } = bindings.get(d)!;
	/** Those that postMessage() is sending: child_process uses kTransfer too, for the handle itself. */
	const posting = new WeakSet<object>();
	for (const { prototype } of classes) {
		const { [kTransfer]: transfer, [kTransferList]: list, [kDeserialize]: deserialize } = prototype;
		Object.assign(prototype, {
			[kTransferList]() {
				// (It throws if this cannot be sent.)
				list.call(this);
				posting.add(this);
				d.process.nextTick(() => posting.delete(this));
				return [];
			},
			[kTransfer]() {
				const { data, ...rest } = transfer.call(this);
				if (!posting.delete(this)) return { ...rest, data };
				return { ...rest, data: { ...data, handle: data.handle.release() } };
			},
			[kDeserialize](data: any) {
				deserialize.call(this, data.handle instanceof TCP ? data : { ...data, handle: new TCP(TCP.SOCKET).take(data.handle) });
			},
		});
	}
}

export const net: ModuleSpec = {
	names: [
		"net", "tls", "_tls_common", "_tls_wrap", "dns", "dns/promises", "child_process", "http", "https",
		"_http_agent", "_http_client", "_http_common", "_http_incoming", "_http_outgoing", "_http_server", "_stream_wrap",
	],
	compiled: /^(net|tls|_tls_common|_tls_wrap|dns|dns\/promises|child_process|https?|_http_\w+|_stream_wrap|internal\/(stream_base_commons|js_stream_socket|socket_list|child_process|child_process\/serialization|tls\/.+|dns\/.+))$/,
	native: true,
	started: {
		"net": (m, d) => sendSockets([m.Socket, m.Server, m.BoundSocket], d),
		// --dns-result-order
		"internal/dns/utils": (m) => m.initializeDns(),
	},
	replaced: (d) => ({
		// http.js gives undici's classes, which are the globals; its other use, a proxy for fetch, has no dispatcher to set here.
		"internal/deps/undici/undici": () => ({
			get WebSocket() { return globalThis.WebSocket; },
			get CloseEvent() { return (globalThis as any).CloseEvent; },
			get MessageEvent() { return globalThis.MessageEvent; },
		}),
		// The platform's would look at the platform's own descriptors.
		"internal/util": () => Object.create(d.lib.require("internal/util") as object, {
			guessHandleType: { value: (fd: number) => bindings.get(d)!.guessHandleType(fd) },
		}),
	}),
	binding(name, d, require, internalBinding) {
		switch (name) {
			case "tcp_wrap":
			case "pipe_wrap":
			case "stream_wrap": return netBinding(d, require, internalBinding)[name];
			case "tls_wrap": return createTlsBinding(d, netBinding(d, require, internalBinding));
			case "crypto": return createTlsCryptoBinding(d);
			case "http_parser": return createHttpBinding(d, netBinding(d, require, internalBinding));
			case "cares_wrap": return createCaresBinding(d, require, internalBinding);
			case "process_wrap":
			case "spawn_sync": {
				const fs = d.builtin("fs"), guest = netBinding(d, require, internalBinding);
				const child = createChildBinding({
					get svc() { return d.svc(); }, hold: d.hold, Buffer: d.builtin("buffer").Buffer, Duplex: d.builtin("stream").Duplex, nextTick: d.process.nextTick, setImmediate: d.builtin("timers").setImmediate, process: d.process,
					unlink: (path) => { try { fs.unlinkSync(path); } catch { /* gone already */ } }, writeFile: (path, data) => fs.writeFileSync(path, data),
					net: () => require("net"), allowed: d.permission && ((file) => d.permission!.check("child", file)), Pipe: guest.Pipe, uv: guest.uv,
				});
				return child.binding(name);
			}
		}
		return undefined;
	},
};
