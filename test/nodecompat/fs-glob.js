// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// fs.glob, fs.cp and the stream classes; run under real Node and as the guest's node, and diff.
const fs = require('fs'), os = require('os'), path = require('path');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'g-'));
process.chdir(root);
for (const f of ['a.js', 'b.txt', '.hidden.js', 'src/c.js', 'src/deep/d.js', 'src/deep/e.json', 'node_modules/x/i.js']) {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, f);
}
const g = (p, o) => console.log(JSON.stringify(p), JSON.stringify(fs.globSync(p, o).map(String).sort()));
g('*.js'); g('**/*.js'); g('src/**'); g('src/*/*.{js,json}'); g('{a.js,src/c.js}'); g('nothing/*'); g('a.js');
g('**/*.js', { exclude: ['node_modules/**'] }); g('*.js', { cwd: 'src' }); g(['*.txt', 'src/*.js']);
fs.cpSync('src', 'copy', { recursive: true });
console.log('cp', JSON.stringify(fs.readdirSync('copy', { recursive: true }).sort()), fs.readFileSync('copy/deep/d.js', 'utf8'));
console.log('classes', fs.createReadStream('a.js') instanceof fs.ReadStream, fs.createWriteStream('w') instanceof fs.WriteStream);
(async () => {
  const got = []; for await (const f of fs.promises.glob('src/**/*.js')) got.push(f); console.log('async glob', JSON.stringify(got.sort()));
  let s = ''; for await (const c of new fs.ReadStream('src/c.js')) s += c; console.log('stream', s);
  const m = await import('node:fs'); console.log('named', typeof m.globSync, typeof m.watch);
  fs.rmSync(root, { recursive: true });
})();
