// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
exports.a = 1;
exports.b = function b() { return "b"; };
module.exports.c = "c";
Object.defineProperty(exports, "d", { enumerable: true, value: "d" });
console.log("cjs.cjs evaluated");
