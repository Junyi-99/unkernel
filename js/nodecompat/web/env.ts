// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// process.env as Node's C++ has it (node_env_var.cc): what is set becomes a
// string, and no property is other than a plain one.

const refused = (message: string) => Object.assign(new TypeError(`'process.env' ${message}`), { code: "ERR_INVALID_OBJECT_DEFINE_PROPERTY" });

export function envObject(vars: Record<string, string>): Record<string, string> {
	/** Throws for a symbol, as String() would not. */
	const text = (v: unknown): string => `${v as string}`;
	return new Proxy({ ...vars }, {
		set(t, key, value) {
			t[text(key)] = text(value);
			return true;
		},
		deleteProperty: (t, key) => typeof key === "symbol" || delete t[key],
		defineProperty(t, key, d) {
			if ("value" in d) {
				if (!d.configurable || !d.writable || !d.enumerable) throw refused("only accepts a configurable, writable, and enumerable data descriptor");
				t[text(key)] = text(d.value);
				return true;
			}
			throw refused(d.get || d.set ? "does not accept an accessor(getter/setter) descriptor" : "only accepts a configurable, writable, and enumerable data descriptor");
		},
	});
}
