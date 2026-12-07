// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
const fs = require('fs'), os = require('os'), path = require('path');
const t = () => Number(process.hrtime.bigint()) / 1e6;
const out = {};
function run(name, f) { const s = t(); f(); out[name] = +(t() - s).toFixed(1); }
run('fib(30)', () => { const fib = n => n < 2 ? n : fib(n-1) + fib(n-2); fib(30); });
run('json 2MB x5', () => { const o = Array.from({length: 20000}, (_, i) => ({i, s: 'x'.repeat(50), a: [1,2,3]})); for (let k = 0; k < 5; k++) JSON.parse(JSON.stringify(o)); });
run('sort 300k', () => { const a = Array.from({length: 300000}, (_, i) => (i * 2654435761) % 1000003); a.sort((x, y) => x - y); });
run('string/regex', () => { let s = ''; for (let i = 0; i < 100000; i++) s += 'abc' + i + ' '; s.replace(/\d+/g, m => m.length).split(' ').length; });
const d = fs.mkdtempSync(path.join(os.tmpdir(), 'b-'));
run('fs write 1000 files', () => { for (let i = 0; i < 1000; i++) fs.writeFileSync(path.join(d, i + '.txt'), 'hello ' + i); });
run('fs read+stat 1000', () => { for (let i = 0; i < 1000; i++) { fs.statSync(path.join(d, i + '.txt')); fs.readFileSync(path.join(d, i + '.txt'), 'utf8'); } });
run('fs readdir x200', () => { for (let i = 0; i < 200; i++) fs.readdirSync(d); });
fs.rmSync(d, { recursive: true });
console.log(JSON.stringify(out));
