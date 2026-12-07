// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
try { require("./tla.mjs"); module.exports = "no error"; } catch (e) { module.exports = e.code; }
