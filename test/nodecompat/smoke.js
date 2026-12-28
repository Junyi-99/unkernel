// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
const fs = require('fs'), path = require('path'), os = require('os');
const out = [];
const log = (...a) => out.push(a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' '));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-'));
const p = (...a) => path.join(root, ...a);
const t = (name, f) => { try { log(name, f()); } catch (e) { log(name, 'THROW', e.code, e.syscall, String(e.message).replace(root, '<root>')); } };

// fs basics
t('write/read', () => { fs.writeFileSync(p('a.txt'), 'héllo'); return fs.readFileSync(p('a.txt'), 'utf8'); });
t('buffer', () => fs.readFileSync(p('a.txt')).length);
t('append', () => { fs.appendFileSync(p('a.txt'), '!'); return fs.readFileSync(p('a.txt'), 'utf8'); });
t('stat', () => { const s = fs.statSync(p('a.txt')); return [s.size, s.isFile(), s.isDirectory(), (s.mode & 0o777).toString(8)]; });
t('enoent', () => fs.readFileSync(p('nope')));
t('enoent stat', () => fs.statSync(p('nope')));
t('noThrow', () => fs.statSync(p('nope'), { throwIfNoEntry: false }));
t('eexist', () => fs.mkdirSync(p('a.txt')));
t('enotdir', () => fs.readdirSync(p('a.txt')));
t('eisdir', () => fs.readFileSync(root));
t('mkdir -p', () => fs.mkdirSync(p('x/y/z'), { recursive: true }).replace(root, '<root>'));
t('mkdir -p again', () => fs.mkdirSync(p('x/y/z'), { recursive: true }));
t('readdir', () => fs.readdirSync(root).sort());
t('withFileTypes', () => fs.readdirSync(root, { withFileTypes: true }).map(d => [d.name, d.isDirectory()]).sort());
t('recursive', () => fs.readdirSync(root, { recursive: true }).sort());
t('rename', () => { fs.renameSync(p('a.txt'), p('b.txt')); return [fs.existsSync(p('a.txt')), fs.existsSync(p('b.txt'))]; });
t('copy', () => { fs.copyFileSync(p('b.txt'), p('c.txt')); return fs.readFileSync(p('c.txt'), 'utf8'); });
t('symlink', () => { fs.symlinkSync(p('b.txt'), p('l')); return [fs.readlinkSync(p('l')).replace(root, '<root>'), fs.lstatSync(p('l')).isSymbolicLink(), fs.readFileSync(p('l'), 'utf8')]; });
t('realpath', () => fs.realpathSync(p('l')).replace(fs.realpathSync(root), '<root>'));
t('chmod', () => { fs.chmodSync(p('c.txt'), 0o600); return (fs.statSync(p('c.txt')).mode & 0o777).toString(8); });
t('utimes', () => { fs.utimesSync(p('c.txt'), 1000, 2000); return fs.statSync(p('c.txt')).mtimeMs; });
t('truncate', () => { fs.truncateSync(p('c.txt'), 2); return fs.readFileSync(p('c.txt'), 'utf8').length; });
t('fd rw', () => { const fd = fs.openSync(p('d.bin'), 'w+'); fs.writeSync(fd, Buffer.from('0123456789')); const b = Buffer.alloc(4); const n = fs.readSync(fd, b, 0, 4, 3); fs.closeSync(fd); return [n, b.toString()]; });
t('fd append pos', () => { const fd = fs.openSync(p('d.bin'), 'r+'); fs.writeSync(fd, 'AB', 0); fs.closeSync(fd); return fs.readFileSync(p('d.bin'), 'latin1'); });
t('big file', () => { const b = Buffer.alloc(3 * 1024 * 1024 + 17, 7); fs.writeFileSync(p('big'), b); const r = fs.readFileSync(p('big')); return [r.length, r.equals(b)]; });
t('access', () => { fs.accessSync(p('b.txt')); return 'ok'; });
t('access fail', () => fs.accessSync(p('zzz')));
t('unlink', () => { fs.unlinkSync(p('c.txt')); return fs.existsSync(p('c.txt')); });
t('rmdir nonempty', () => fs.rmdirSync(p('x')));
t('rm -rf', () => { fs.rmSync(p('x'), { recursive: true }); return fs.existsSync(p('x')); });
t('rm force', () => fs.rmSync(p('nope'), { force: true }));
t('rm missing', () => fs.rmSync(p('nope')));
t('cwd', () => { process.chdir(root); return [process.cwd() === root, fs.readFileSync('b.txt', 'utf8')]; });
t('relative path', () => [path.resolve('b.txt') === root + '/b.txt', path.posix.resolve('..') === path.dirname(root), path.relative(root, 'x')]);

// modules
fs.mkdirSync(p('node_modules/pkg/lib'), { recursive: true });
fs.writeFileSync(p('node_modules/pkg/package.json'), JSON.stringify({ name: 'pkg', main: './lib/main.js', exports: { '.': { require: './lib/main.js', default: './lib/nope.js' }, './sub/*': './lib/*.js', './package.json': './package.json' } }));
fs.writeFileSync(p('node_modules/pkg/lib/main.js'), 'exports.name = "pkg"; exports.dir = __dirname.split("/").slice(-2).join("/"); exports.sub = require("./other");');
fs.writeFileSync(p('node_modules/pkg/lib/other.js'), 'module.exports = "other";');
fs.writeFileSync(p('node_modules/pkg/lib/x.js'), 'module.exports = "x-sub";');
fs.writeFileSync(p('data.json'), '{"a":[1,2,3]}');
fs.writeFileSync(p('cycle-a.js'), 'exports.a1 = 1; const b = require("./cycle-b"); exports.a2 = b.seenA1;');
fs.writeFileSync(p('cycle-b.js'), 'exports.seenA1 = require("./cycle-a").a1;');
fs.writeFileSync(p('throws.js'), 'throw new Error("boom")');
fs.mkdirSync(p('dir'));
fs.writeFileSync(p('dir/index.js'), 'module.exports = "dir-index";');
t('require pkg', () => require(p('node_modules/pkg')));
const rq = require('module').createRequire(p('x.js'));
t('require bare', () => rq('pkg'));
t('require subpath', () => rq('pkg/sub/x'));
t('require not exported', () => rq('pkg/lib/other'));
t('require json', () => rq('./data.json'));
t('require dir', () => rq('./dir'));
t('require cycle', () => rq('./cycle-a'));
t('require throws', () => rq('./throws.js'));
t('require missing', () => rq('./missing').x);
t('require missing bare', () => rq('nopkg-xyz'));
t('require.resolve', () => rq.resolve('pkg').replace(fs.realpathSync(root), '<root>'));
t('builtin', () => [typeof rq('node:path').join, typeof rq('util').inspect, rq('os').EOL === '\n']);
t('refused', () => rq('net'));

// misc process
log('argv', process.argv.slice(2), process.platform, typeof process.pid, process.exitCode, process.stdout.isTTY === undefined || typeof process.stdout.isTTY === 'boolean');
log('env', process.env.HOME !== undefined, typeof process.env.PATH);

(async () => {
  const fsp = require('fs/promises');
  log('async read', await fsp.readFile(p('b.txt'), 'utf8'));
  log('async stat', (await fsp.stat(p('b.txt'))).size);
  await fsp.writeFile(p('e.txt'), 'async-written');
  log('async dir', (await fsp.readdir(root)).sort().join(','));
  try { await fsp.readFile(p('nope')); } catch (e) { log('async err', e.code, e.syscall); }
  const fh = await fsp.open(p('e.txt'), 'r'); const r = await fh.read(Buffer.alloc(5), 0, 5, 0); await fh.close(); log('filehandle', r.bytesRead);
  await new Promise(res => fs.readFile(p('e.txt'), 'utf8', (e, d) => { log('callback', e, d); res(); }));
  await new Promise(res => fs.readFile(p('nope'), (e) => { log('callback err', e.code); res(); }));
  // streams
  await new Promise(res => { const ws = fs.createWriteStream(p('s.txt')); ws.write('line1\n'); ws.write('line2\n'); ws.end('line3\n', res); });
  const lines = []; const rl = require('readline').createInterface({ input: fs.createReadStream(p('s.txt')) }); for await (const l of rl) lines.push(l); log('stream lines', lines);
  fs.rmSync(root, { recursive: true });
  log('cleaned', fs.existsSync(root));
  console.log(out.join('\n'));
  console.error('to-stderr');
  process.exitCode = 3;
})();
