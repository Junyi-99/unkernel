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
import { createTlsBinding } from "../tlsbinding.ts";

const bindings = new WeakMap<ModuleDeps, NetBinding>();
/** The sockets' binding of a program, also for other modules that need native streams of them (nativeStream()). */
export function netBinding(d: ModuleDeps, require: (id: string) => any, internalBinding: (name: string) => any): NetBinding {
	let b = bindings.get(d);
	if (!b) bindings.set(d, (b = createNetBinding(d, require, internalBinding)));
	return b;
}

export const net: ModuleSpec = {
	names: [
		"net", "tls", "_tls_common", "_tls_wrap", "dns", "dns/promises", "child_process", "http", "https",
		"_http_agent", "_http_client", "_http_common", "_http_incoming", "_http_outgoing", "_http_server",
	],
	compiled: /^(net|tls|_tls_common|_tls_wrap|dns|dns\/promises|child_process|https?|_http_\w+|internal\/(stream_base_commons|js_stream_socket|socket_list|child_process|child_process\/serialization|tls\/.+|dns\/.+))$/,
	native: true,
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
			case "cares_wrap": return createCaresBinding(d);
			case "process_wrap":
			case "spawn_sync": {
				const fs = d.builtin("fs"), guest = netBinding(d, require, internalBinding);
				const child = createChildBinding({
					get svc() { return d.svc(); }, hold: d.hold, Buffer: d.builtin("buffer").Buffer, Duplex: d.builtin("stream").Duplex, nextTick: d.process.nextTick, process: d.process, cwd: d.cwd,
					unlink: (path) => { try { fs.unlinkSync(path); } catch { /* gone already */ } }, writeFile: (path, data) => fs.writeFileSync(path, data),
					net: () => require("net"), allowed: d.permission && ((file) => d.permission!.check("child", file)), Pipe: guest.Pipe, uv: guest.uv,
				});
				return child.binding(name);
			}
		}
		return undefined;
	},
};
