// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Node's `dns` through the guest's resolver (getaddrinfo, kwcmd.c LOOKUP):
// lookup() and what can be built on it (resolve4/resolve6, which here
// answer from the same lookup and carry no TTLs). The record types of a
// real resolver (MX, TXT, SRV, ...) are not available: they fail with
// ENOTIMP.

import type { Svc } from "./svc.ts";

const GAI: Record<number, string> = { 1001: "EAI_BADFLAGS", 1002: "ENOTFOUND", 1003: "EAI_AGAIN", 1004: "EAI_FAIL", 1006: "EAI_FAMILY", 1008: "EAI_SERVICE", 1010: "EAI_MEMORY" };

export interface DnsDeps {
	svc: Svc;
	hold(d: number): void;
	host: typeof import("node:net");
	readFile(path: string): string | undefined;
}

export function createDns(d: DnsDeps) {
	const { svc } = d;
	const gai = (errno: number, hostname: string, syscall = "getaddrinfo") => {
		const code = GAI[errno] ?? "EAI_FAIL";
		return Object.assign(new Error(`${syscall} ${code} ${hostname}`), { errno: -errno, code, syscall, hostname });
	};
	const bad = (code: string, msg: string) => Object.assign(new TypeError(msg), { code });

	function lookup(hostname: string, options?: any, callback?: any): any {
		if (typeof options === "function") {
			callback = options;
			options = {};
		}
		if (typeof callback !== "function") throw bad("ERR_INVALID_ARG_TYPE", `The "callback" argument must be of type function. Received ${callback === undefined ? "undefined" : typeof callback}`);
		let family = 0, all = false, verbatim = true;
		if (typeof options === "number") family = options;
		else if (options) {
			family = options.family === "IPv4" ? 4 : options.family === "IPv6" ? 6 : options.family ?? 0;
			all = !!options.all;
			if (options.verbatim === false) verbatim = false;
		}
		if (family !== 0 && family !== 4 && family !== 6) throw bad("ERR_INVALID_ARG_VALUE", `The property 'options.family' must be one of: 0, 4, 6. Received ${family}`);
		if (hostname === "" || hostname === undefined || hostname === null) {
			process.nextTick(() => (all ? callback(null, []) : callback(null, null, family === 6 ? 6 : 4)));
			return {};
		}
		if (typeof hostname !== "string") throw bad("ERR_INVALID_ARG_TYPE", `The "hostname" argument must be of type string. Received ${typeof hostname}`);
		const ip = d.host.isIP(hostname);
		if (ip) {
			process.nextTick(() => (all ? callback(null, [{ address: hostname, family: ip }]) : callback(null, hostname, ip)));
			return {};
		}
		d.hold(1);
		svc.lookup(hostname, family as 0 | 4 | 6).then((r) => {
			d.hold(-1);
			if (!Array.isArray(r)) return callback(gai(r.errno, hostname));
			let list = r;
			if (!verbatim) list = [...r.filter((x) => x.family === 4), ...r.filter((x) => x.family === 6)];
			if (!list.length) return callback(gai(1002, hostname));
			if (all) callback(null, list);
			else callback(null, list[0]!.address, list[0]!.family);
		}, (e: Error) => {
			d.hold(-1);
			callback(e);
		});
		return {};
	}
	const lookupP = (hostname: string, options?: any) => new Promise<any>((resolve, reject) => {
		lookup(hostname, options, (err: Error | null, address: any, family: number) => (err ? reject(err) : resolve(options?.all ? address : { address, family })));
	});

	function resolveWith(family: 4 | 6) {
		return (hostname: string, options?: any, callback?: any) => {
			if (typeof options === "function") {
				callback = options;
				options = {};
			}
			lookup(hostname, { family, all: true }, (err: Error | null, list: Array<{ address: string }>) => {
				if (err) {
					if ((err as any).code === "ENOTFOUND") (err as any).syscall = family === 4 ? "queryA" : "queryAaaa";
					return callback(err);
				}
				callback(null, options?.ttl ? list.map((x) => ({ address: x.address, ttl: 60 })) : list.map((x) => x.address));
			});
		};
	}
	const resolve4 = resolveWith(4), resolve6 = resolveWith(6);
	const notImpl = (name: string) => (...args: any[]) => {
		const cb = args.find((a) => typeof a === "function");
		const e = Object.assign(new Error(`${name} ENOTIMP`), { code: "ENOTIMP", syscall: name });
		if (cb) process.nextTick(cb, e);
		else throw e;
	};
	function resolve(hostname: string, rrtype?: any, callback?: any) {
		if (typeof rrtype === "function") {
			callback = rrtype;
			rrtype = "A";
		}
		if (rrtype === undefined || rrtype === "A") return resolve4(hostname, callback);
		if (rrtype === "AAAA") return resolve6(hostname, callback);
		return notImpl("query" + rrtype)(callback);
	}
	const servers = () => {
		const txt = d.readFile("/etc/resolv.conf") ?? "";
		return [...txt.matchAll(/^\s*nameserver\s+(\S+)/gm)].map((m) => m[1]!);
	};
	const promisify1 = (fn: (...a: any[]) => void) => (...a: any[]) => new Promise<any>((res, rej) => fn(...a, (e: Error | null, v: any) => (e ? rej(e) : res(v))));
	const promises: any = {
		lookup: lookupP,
		resolve: promisify1(resolve), resolve4: promisify1(resolve4), resolve6: promisify1(resolve6),
		getServers: servers, setServers() {}, setDefaultResultOrder() {}, getDefaultResultOrder: () => "verbatim",
	};
	for (const n of ["resolveMx", "resolveTxt", "resolveSrv", "resolveNs", "resolveCname", "resolveSoa", "resolveNaptr", "resolvePtr", "resolveCaa", "resolveAny", "reverse"]) promises[n] = promisify1(notImpl(n));
	const mod: any = {
		lookup, resolve, resolve4, resolve6, getServers: servers, setServers() {}, setDefaultResultOrder() {}, getDefaultResultOrder: () => "verbatim", promises,
		lookupService: notImpl("getnameinfo"),
		Resolver: class Resolver {
			resolve = resolve; resolve4 = resolve4; resolve6 = resolve6; getServers = servers; setServers() {} cancel() {}
		},
		ADDRCONFIG: 1024, V4MAPPED: 2048, ALL: 256,
		NODATA: "ENODATA", FORMERR: "EFORMERR", SERVFAIL: "ESERVFAIL", NOTFOUND: "ENOTFOUND", NOTIMP: "ENOTIMP", REFUSED: "EREFUSED", BADQUERY: "EBADQUERY",
		BADNAME: "EBADNAME", BADFAMILY: "EBADFAMILY", BADRESP: "EBADRESP", CONNREFUSED: "ECONNREFUSED", TIMEOUT: "ETIMEOUT", EOF: "EOF", FILE: "EFILE",
		NOMEM: "ENOMEM", DESTRUCTION: "EDESTRUCTION", BADSTR: "EBADSTR", BADFLAGS: "EBADFLAGS", NONAME: "ENONAME", BADHINTS: "EBADHINTS", NOTINITIALIZED: "ENOTINITIALIZED",
		LOADIPHLPAPI: "ELOADIPHLPAPI", ADDRGETNETWORKPARAMS: "EADDRGETNETWORKPARAMS", CANCELLED: "ECANCELLED",
	};
	mod.promises.Resolver = mod.Resolver;
	return mod;
}
