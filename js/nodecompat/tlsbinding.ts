// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// internalBinding 'tls_wrap' for Node's lib/internal/tls/wrap.js on the
// guest: the platform's own TLS engine, which reads and writes native
// streams, over the guest's sockets (netbinding.ts nativeStream()).

import type { ModuleDeps } from "./nodemods.ts";
import type { NetBinding } from "./netbinding.ts";

export function createTlsBinding(d: ModuleDeps, net: NetBinding) {
	const native = d.lib.internalBinding("tls_wrap") as any;
	return {
		...native,
		wrap(handle: unknown, ...rest: unknown[]) {
			if (!(handle instanceof net.LibuvStreamWrap)) return native.wrap(handle, ...rest);
			// (What cannot be read ends the encrypted stream above too, whose reader finds the status where it looks for it.)
			const tls = native.wrap(net.nativeStream(handle, () => tls.onread()), ...rest);
			return tls;
		},
	};
}
