// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// dgram: Node's own lib/ on the guest (nodemods.ts), its sockets being the
// guest's (udpbinding.ts).

import type { ModuleDeps, ModuleSpec } from "../nodemods.ts";
import { createUdpBinding } from "../udpbinding.ts";

/** libuv's: not every platform has it (the browser's). */
const UV_UDP_REUSEADDR = 4;

const bindings = new WeakMap<ModuleDeps, ReturnType<typeof createUdpBinding>>();
const udp = (d: ModuleDeps) => {
	let b = bindings.get(d);
	if (!b) bindings.set(d, (b = createUdpBinding(d)));
	return b;
};

/** A module of lib/, for which a file descriptor (internal/util's guessHandleType) is the guest process's: bind({ fd }). */
function onGuestFds(d: ModuleDeps, require: (id: string) => any, id: string): unknown {
	const util = () => {
		const u = require("internal/util");
		return Object.create(u, { guessHandleType: { value: udp(d).guessHandleType } });
	};
	const m = { exports: {} };
	const fn = d.lib.compile(d.lib.source(id), ["exports", "require", "module", "process", "internalBinding", "primordials"], `node:${id}`);
	fn(m.exports, (name: string) => (name === "internal/util" ? util() : require(name)), m, d.process,
		(name: string) => (name === "udp_wrap" ? udp(d).binding : name === "constants" ? { os: { UV_UDP_REUSEADDR } } : d.lib.internalBinding(name)), d.lib.primordials);
	return m.exports;
}

export const dgram: ModuleSpec = {
	names: ["dgram"],
	compiled: /^(dgram|internal\/dgram)$/,
	replaced: (d, require) => ({
		"dgram": () => onGuestFds(d, require, "dgram"),
		"internal/dgram": () => onGuestFds(d, require, "internal/dgram"),
	}),
	binding: (name, d) => (name === "udp_wrap" ? udp(d).binding : undefined),
};
