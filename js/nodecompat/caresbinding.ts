// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// What Node's lib/dns.js gets from C++ (internalBinding 'cares_wrap',
// src/cares_wrap.cc), on the guest: names are looked up by the guest's
// getaddrinfo() and getnameinfo() (kwcmd.c LOOKUP, LOOKUPSERVICE), and
// dns.Resolver asks name servers itself (dnsclient.ts).

import { createChannelWrap } from "./dnsclient.ts";
import { Args } from "./protocol.ts";
import type { ModuleDeps } from "./nodemods.ts";
import { uvErrno } from "./processbinding.ts";
import { FSOP, u32 } from "./svc.ts";

/** getaddrinfo()'s errors to libuv's names of them. */
const EAI: Record<number, string> = {
	1: "UV_EAI_BADFLAGS", 2: "UV_EAI_NONAME", 3: "UV_EAI_AGAIN", 4: "UV_EAI_FAIL", 5: "UV_EAI_NODATA", 6: "UV_EAI_FAMILY", 7: "UV_EAI_SOCKTYPE", 8: "UV_EAI_SERVICE",
	10: "UV_EAI_MEMORY", 12: "UV_EAI_OVERFLOW",
};
const IPV4_FIRST = 1, IPV6_FIRST = 2;

export function createCaresBinding(d: ModuleDeps, require: (id: string) => any, internalBinding: (name: string) => any) {
	const platform = d.lib.internalBinding("cares_wrap") as any;
	const uv = d.lib.internalBinding("uv") as Record<string, number>;
	const { AsyncResource } = d.builtin("async_hooks") as typeof import("node:async_hooks");
	const errnoOf = uvErrno(d.lib);
	const status = (errno: number): number => (errno < 1000 ? errnoOf(errno) : uv[EAI[errno - 1000] ?? "UV_EAI_FAIL"]!);
	const dec = new TextDecoder();

	/** Call req.oncomplete when `work` is done, as a callback of the request's. */
	function complete(provider: string, req: any, work: Promise<unknown[]>): number {
		const scope = new AsyncResource(provider);
		work.then((args) => void d.process.nextTick(() => scope.runInAsyncScope(req.oncomplete, req, ...args)));
		return 0;
	}

	return {
		...platform,
		// The guest's getaddrinfo() has Linux's.
		AI_ADDRCONFIG: 0x20, AI_ALL: 0x10, AI_V4MAPPED: 0x08,
		ChannelWrap: createChannelWrap(d, require, internalBinding),
		QueryReqWrap: class QueryReqWrap {},
		GetAddrInfoReqWrap: class GetAddrInfoReqWrap {},
		GetNameInfoReqWrap: class GetNameInfoReqWrap {},
		getaddrinfo(req: unknown, hostname: string, family: 0 | 4 | 6, flags: number, order: number): number {
			return complete("GETADDRINFOREQWRAP", req, d.svc().lookup(hostname, family, flags).then((r) => {
				if (!Array.isArray(r)) return [status(r.errno)];
				const of = (f: 4 | 6) => r.filter((a) => a.family === f);
				const all = order === IPV4_FIRST ? [...of(4), ...of(6)] : order === IPV6_FIRST ? [...of(6), ...of(4)] : r;
				// getaddrinfo() names an address once for each kind of socket it was asked for.
				return [0, [...new Set(all.map((a) => a.address))]];
			}));
		},
		getnameinfo(req: unknown, address: string, port: number): number {
			return complete("GETNAMEINFOREQWRAP", req, d.svc().callAsync(FSOP.LOOKUPSERVICE, new Args().str(address).u32(port)).then(({ errno, data }) => {
				if (errno) return [status(errno)];
				const n = u32(data);
				return [0, dec.decode(data.subarray(4, 4 + n)), dec.decode(data.subarray(8 + n))];
			}));
		},
	};
}
