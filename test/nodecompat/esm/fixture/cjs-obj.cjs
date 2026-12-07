// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
const x = 1, helper = 5;
module.exports = { x, helper, "quoted-key": x, ...require("./cjs.cjs") };
