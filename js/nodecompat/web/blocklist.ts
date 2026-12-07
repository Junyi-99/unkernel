// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// node:net's BlockList, which Node implements natively: addresses, ranges and
// subnets, an IPv4 rule matching the IPv4-mapped IPv6 form too.

const invalid = (what: string) => Object.assign(new TypeError(`The ${what} is invalid`), { code: "ERR_INVALID_ARG_VALUE" });

/** The address as a number, IPv4 in its mapped place in IPv6's space. */
function parse(address: string, family: string): bigint {
	const v4 = (s: string): bigint => {
		const parts = s.split(".");
		if (parts.length !== 4 || !parts.every((p) => /^(0|[1-9]\d{0,2})$/.test(p) && Number(p) < 256)) throw invalid("address");
		return parts.reduce((n, p) => (n << 8n) | BigInt(p), 0n);
	};
	if (family === "ipv4") return 0xffff_0000_0000n | v4(address);
	let text = address.split("%")[0]!;
	const tail = /:(\d+\.\d+\.\d+\.\d+)$/.exec(text);
	if (tail) {
		const n = v4(tail[1]!);
		text = `${text.slice(0, -tail[1]!.length)}${(n >> 16n).toString(16)}:${(n & 0xffffn).toString(16)}`;
	}
	const halves = text.split("::");
	const left = halves[0] ? halves[0].split(":") : [], right = halves[1] ? halves[1].split(":") : [];
	const gap = 8 - left.length - right.length;
	if (halves.length > 2 || (halves.length === 1 ? gap !== 0 : gap < 1)) throw invalid("address");
	const groups = [...left, ...Array<string>(halves.length === 2 ? gap : 0).fill("0"), ...right];
	if (!groups.every((g) => /^[0-9a-f]{1,4}$/i.test(g))) throw invalid("address");
	return groups.reduce((n, g) => (n << 16n) | BigInt(`0x${g}`), 0n);
}

type Address = string | { address: string; family: string };
const read = (a: Address, family: string) => {
	const [address, kind] = typeof a === "string" ? [a, family] : [a.address, a.family];
	const type = String(kind).toLowerCase();
	if (type !== "ipv4" && type !== "ipv6") throw invalid("family");
	return { address, type: type === "ipv4" ? "IPv4" : "IPv6", n: parse(address, type) };
};

export class BlockList {
	#ranges: [bigint, bigint][] = [];
	#rules: string[] = [];

	get rules(): string[] {
		return [...this.#rules].reverse();
	}

	addAddress(address: Address, family = "ipv4"): void {
		const a = read(address, family);
		this.#ranges.push([a.n, a.n]);
		this.#rules.push(`Address: ${a.type} ${a.address}`);
	}

	addRange(start: Address, end: Address, family = "ipv4"): void {
		const a = read(start, family), b = read(end, family);
		if (a.n > b.n) throw invalid("range");
		this.#ranges.push([a.n, b.n]);
		this.#rules.push(`Range: ${a.type} ${a.address}-${b.address}`);
	}

	addSubnet(net: Address, prefix: number, family = "ipv4"): void {
		const a = read(net, family);
		const bits = a.type === "IPv4" ? 32 : 128;
		if (!Number.isInteger(prefix) || prefix < 0 || prefix > bits) throw invalid("prefix");
		const host = (1n << BigInt(bits - prefix)) - 1n;
		this.#ranges.push([a.n & ~host, a.n | host]);
		this.#rules.push(`Subnet: ${a.type} ${a.address}/${prefix}`);
	}

	check(address: Address, family = "ipv4"): boolean {
		let n: bigint;
		try {
			n = read(address, family).n;
		} catch {
			return false;
		}
		return this.#ranges.some(([from, to]) => n >= from && n <= to);
	}
}
