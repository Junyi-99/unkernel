// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// V8's private symbols, which lib/ and C++ put on objects of the program's:
// here a symbol whose property nobody sees on the object. It is an accessor
// of Object.prototype over a WeakMap (an object without that prototype gets
// an own property).

const { defineProperty } = Object;

export function privateSymbol(name: string): symbol {
	const s = Symbol(name), values = new WeakMap<object, unknown>();
	defineProperty(Object.prototype, s, {
		configurable: true, enumerable: false,
		get(this: object) { return values.get(this); },
		set(this: object, v) { values.set(this, v); },
	});
	return s;
}
