// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
const fs = require('fs'); const t = () => Number(process.hrtime.bigint()) / 1e3;
let s = t(); for (let i = 0; i < 3000; i++) fs.statSync('/tmp'); console.log('statSync  us/op', ((t() - s) / 3000).toFixed(1));
s = t(); (async () => { for (let i = 0; i < 1000; i++) await fs.promises.stat('/tmp'); console.log('promises.stat us/op', ((t() - s) / 1000).toFixed(1));
  s = t(); await Promise.all(Array.from({ length: 1000 }, () => fs.promises.stat('/tmp'))); console.log('promises.stat x1000 parallel us/op', ((t() - s) / 1000).toFixed(1)); })();
