// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
export const answer = 42;
export function twice(x) { return x * 2; }
export default class Thing { static kind = "thing"; }
export let counter = 0;
export const bump = () => ++counter;
console.log("lib.mjs evaluated");
