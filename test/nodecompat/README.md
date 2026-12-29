# nodecompat tests

`js/nodecompat/` runs a guest's `node` on the host's JS engine. These
scripts run unchanged under real Node and under it, so the first is the
reference:

- `smoke.js`: fs, module resolution and process behavior; prints one line
  per check. Run it with real Node and as the guest's `node`, and diff the
  outputs (the expected difference: the guest's umask in `stat`).
- `bench.js`, `empty.js`: CPU work, small-file fs work and start-up, for
  before (the guest's own Alpine `node`, an aarch64 binary on kwemu) and
  after (nodecompat). `rtt.js` measures one file system round trip.

```sh
node js/cli.ts --node-compat --mount test/nodecompat:/t:ro --run "node /t/smoke.js x y"
```

## ES modules and worker_threads

Each of these also runs unchanged under real Node (copy `test/nodecompat` to
a directory with no `"type": "module"` above it, since the repository's own
package.json has one) and as the guest's `node`; diff the two outputs.

- `esm-main.mjs` copies `esm/fixture` to a temporary directory
  (`_node_modules` there becomes `node_modules`, which .gitignore would
  drop) and runs its `main.mjs`: named, default, live bindings and
  namespace imports, CommonJS named exports (lexer) and `module.exports`,
  `exports`/`imports` maps with the `import` condition, JSON imports with
  attributes, typeless `.js` sniffed as ESM, `import.meta`, top-level await,
  `import()`, `require(esm)`, builtins (`fs`, `fs/promises`, `os`,
  `process`, `tty`, `module`, native ones), the error codes of failures.
- `cjs-import.js`: `import()` in a CommonJS file, next to comments and strings that
  look like one. The expected difference in a browser: `in an eval`, whose code
  the runtime does not see;
- `cjs-resolve.js`: what `require()` finds and in which order, and that it sees
  files as they are at that moment (changed, made or removed meanwhile).
- `esm-cjs-main.js`: a CommonJS program using `import()` and `require(esm)`;
  `esm-exit.mjs throw|exit|code|reject|missing|beforeExit`: exit codes and
  events of an ES module main.
- `worker-main.js`: worker_threads (the program is the worker too):
  workerData/argv/env/eval, messages, transfer, MessagePort passing,
  BroadcastChannel, SharedArrayBuffer and Atomics, `error` and `exit`
  events and codes, stdout/stderr/stdin streams, nested workers, the guest's
  file system from a worker while the parent blocks in `Atomics.wait`,
  `receiveMessageOnPort()` in such a parent, terminate, the main thread outliving its workers.
  Its `limit of memory` is not for a browser, where it ends the page. `worker-esm.mjs`: the
  same from ES modules (an ESM worker, a CommonJS one given by URL).
- `worker-net.js`: processes and sockets of worker threads: children and a
  server in several at once, and what a terminated one leaves open.

How it is wired: `resolve.ts` is the resolver both loaders share (require and
import differ in algorithm and conditions); `esm.ts` has the hooks that
`module.registerHooks` installs on Node (resolution, format, source from the
guest's files, wrappers for CommonJS files and for the runtime's own
builtins); `workers.ts` is the binding under Node's own `worker_threads`
(the platform's worker, which boots the runtime) and `workers-host.ts` gives
every nested worker its own channel to the host's file system, process and
socket handler (a MessageChannel end handed over by the creating worker plus
a blocking buffer of its own), so a nested worker's calls do not pass
through its creator.

`tty-raw.js` needs a terminal: raw mode (set in the guest by kwcmd, TTY op
31), the keys as typed, window size changes; `q` ends it.

## Processes and the network (child_process, net, http, https, tls, dns, fetch)

These run against the guest, not the host: a child is a process of the guest
(started by its kwcmd), a socket belongs to the guest's network namespace. A
program that listens on :3000 is reachable by the guest's `curl`/`wget`, by
`vm.connect(3000)` and by `--forward`; names resolve with the guest's
resolver; `spawn("sh")` is the guest's sh. kwcmd protocol version 3
(`guest/src/kwcmd.c` has the frames; `svc.ts` is the one JS file that knows
them).

- `cp-basic.js`: spawn and its pipes, exit codes and signals, ENOENT (Node's
  error fields), `shell`, `exec`/`execFile` and their promisified forms,
  timeouts, `spawnSync`/`execSync`/`execFileSync` (input, timeout, signal),
  `process.kill`, `fork` with an IPC channel (`cp-child.js`), `unref`.
  `cp-stream.js`: 8 MB through `cat` with backpressure, pipe chains,
  inherit, EPIPE, 50 children, maxBuffer, big sync input and output.
  `cp-fd.js`: the program's open files as a child's stdio (and beyond 2).
  `cp-lat.js`: spawn latency (prints times, not diffed).
- `net-basic.js`: echo server and client, `localhost`, ECONNREFUSED,
  ENOTFOUND, EADDRINUSE, 5 MB both ways, UNIX sockets, half-open,
  timeouts, 20 connections.
- `fs-wait.js`: file system calls that wait for another process (FIFOs, pipes)
  do not hold up the others.
- `dns-basic.js`: `dns.Resolver` against a name server in the same program:
  every kind of record, answers over TCP, several servers, retries, cancel.
- `dgram-basic.js`: what Node's own tests of dgram leave out: the biggest
  datagrams, a program too busy to receive, ECONNREFUSED, multicast, a child
  that takes over a socket; `os.networkInterfaces()` (says ok or FAIL, not diffed).
- `http-basic.js`: server and client of `http` in one program: keep-alive
  and socket reuse, `maxSockets` queueing, chunked, POST bodies up to 1 MB,
  HEAD/204/404, errors (hang up, refused, timeout, abort), pipelined
  requests, HTTP/1.0, a bad request. `http-express.js` runs express (not in
  the repo: `npm i express` somewhere and `NODE_PATH=...`) with `fetch` as the
  client. `http-serve.js` is a server for the guest's own tools:
  `node http-serve.js 3 & wget -qO- http://127.0.0.1:3000/hi`.
  `http-lat.js`: the latency of one round trip (not diffed).
- `confined.js`: what a program finds when it looks for a way to the host: the
  constructors behind native objects, functions of the runtime caught by
  changed prototypes, a thread started with a message of its own, names that
  the whole process shares, nonsense sent to the host (says ok or throws, not
  diffed). See "What keeps a program from the host".
- `internals.js`: `--expose-internals`, V8's options (`flags.ts` says which
  count, and what they do to other programs), vm modules, heap snapshots
  (says ok or throws, not diffed).
- `inspector.js`: that the inspector is refused; with `NODECOMPAT_INSPECTOR=1` for
  the host, profiles, coverage, the REPL's previews, and that a paused program and
  its port end with its process (says ok or FAIL, not diffed).
- `net-tls.js`: https and tls with a certificate (`CERT_DIR` holds
  `key.pem` and `cert.pem`; skipped without), and with `EXTERNAL=1` fetch,
  `https.get` and `dns.lookup` against example.com.

### What keeps a program from the host

On Node the program is a thread of the host's process, in one realm with the
runtime. It can reach objects nobody gives it (the `constructor` of a native
object, a replaced `Function.prototype.call`, a hook of async_hooks), so these
have no power instead of being hidden:

- `node.ts` starts the thread with Node's permission model on: C++ refuses files
  (but for reading the runtime's own), processes, native modules, the inspector,
  WASI, reports and OpenSSL engines.
- `disarm.ts` runs before anything of the program and replaces what that does
  not cover, by a list of what stays: sockets, signals, V8's flags, open
  descriptors, `process.binding`, the platform's `Worker` (whose threads could
  have other options). Threads of the program get the same start, and one with
  other options ends at once.
- `codecache.ts`: V8 loads a code cache (`cachedData` of `node:vm`) without
  checking it, so one that somebody made up is as good as a native module. The
  engine gets only what it has made itself, in the same thread and from the same
  source; any other counts as rejected, and the source is compiled. For the same
  reason `NODE_COMPILE_CACHE` keeps only the JavaScript made of TypeScript.
- `host.ts`, `workers-host.ts` and `flags.ts` check what a worker sends: the
  program can have made it up.

This is as good as V8 and Node are: the memory is one process's. A bug in V8, or
a native object of Node's called in a way that lib/ never does (a failed CHECK),
can end the host's process, and so can a program that uses all of its memory.
A thread with `resourceLimits` ends alone when it reaches its own limit, as far as
that goes: V8 marks without small steps while there is one (`node.ts`), as it
aborts if the limit is reached in one of those.
A program sees some of the host: its processors, the memory and time the whole
process uses, Node's version and path. `Buffer.allocUnsafe()` shows it what the process has freed,
unless the host's process runs with `--zero-fill-buffers`. For code that is
hostile rather than untidy, run the host's process itself in a sandbox.

Node's permission model is not a sandbox against hostile code either, by its own
documentation; it is one of three layers here.

Differences from Node that the diffs show or hide:

- The inspector (`inspector`, `--inspect*`, `node inspect`) and what is made with
  it (`--cpu-prof`, `--heap-prof`, coverage, the REPL's previews) are not there,
  as in a Node built without it: `process.features.inspector` is false, the
  module's functions throw `ERR_INSPECTOR_NOT_AVAILABLE`, the options end the
  program with status 9. `NODECOMPAT_INSPECTOR=1` in the environment of the
  host's process (not the guest's) allows it, for programs you trust: **with it
  a program can get at the host.** A debugger reads the scopes of every function
  in the program's thread, also those of the runtime, which hold what the rest
  of this section takes away. The port is the guest's, the files too.
- Options of V8's that it calls unfinished or for tests, `--allow-natives-syntax`
  too, are taken without effect, as is `v8.setFlagsFromString()` but for
  `--expose-gc`.
- `WebSocket` and `EventSource` cannot connect: the platform's would, from the host.
- `enableTrace` of TLS prints nothing: OpenSSL would, on the host's stderr.
- `breakOnSigint` of vm and the REPL does not stop code that runs.
- Startup snapshots (`--build-snapshot`, `--snapshot-blob`) are refused with
  exit code 9, and `v8.setHeapSnapshotNearHeapLimit()` throws. There is no
  `ShadowRealm`: its module loader would read the host's files.
- A server that listens without a host gets `0.0.0.0` (`family: "IPv4"`),
  because the guest kernel has no IPv6; Node gives `::`.
- `net`, `tls`, `dns`, `http`, `https` and `child_process` are Node's own lib
  (`modules/net.ts`) on one kind of handle, the guest's sockets
  (`netbinding.ts`), with the platform's TLS engine and HTTP parser.
  `NODECOMPAT_NET=own` selects the hand-written ones instead, which are also
  what a browser without node.wasm has (below) and what a guest whose kwcmd is
  too old for the others gets. The next points that name a file of those are about them.
- `child_process`: `spawnSync` has pipes for 0 to 2 only. A request
  (arguments and environment of a spawn) must fit 64 KiB. `uid`/`gid` work for
  a guest process that may. `process.execPath` is `/run/kw/bin/node`, the
  guest's `node` link. (`nodechild.ts` and `childproc.ts`: pipes for 0 to 2
  only in `spawn` too, `fork` without handles or `serialization: "advanced"`,
  its IPC being JSON lines over `/tmp/.unkernel-ipc-*`.)
- `spawnSync`/`execSync` stop the guest's kwcmd from serving anything else
  until the child ends, as they stop the program.
- `dns.Resolver` asks the name
  servers of the guest's `/etc/resolv.conf` itself (`dnsclient.ts`, not
  c-ares): no search domains, no EDNS. (`dns.ts`: lookup and
  resolve4/resolve6 only, answered by lookup.)
- A write counts as done when it is on its way to the guest, up to 256 KiB a
  socket; if the guest cannot write it, the socket fails then.
- `NODE_DEBUG_NATIVE` prints nothing: Node's C++ would, on the host.
- TLS trusts Node's own certificates, and the guest's files where
  `NODE_EXTRA_CA_CERTS`, `--use-system-ca` or `--use-openssl-ca` ask for them.
- `http2` is Node's own over the platform's nghttp2 (`modules/http2.ts`);
  refused in a browser without node.wasm.
- `http.ts` is a port of the HTTP/1.1 parts, not Node's llhttp: no
  `insecureHTTPParser` or header-timeout limits; trailers sent by a client are
  not supported. `tls.ts` uses the platform's certificate store.
- `fetch` is rebuilt on `http`/`https` (`fetch.ts`): the platform's would use
  the host's network. The request body is read whole before it is sent, and
  there is no cache, credentials mode or HTTP/2.

## Node's C++ in browsers

A browser has Node's `lib/` but not what it calls in C++. With `node.wasm`
the guest's `node` there uses Node's own: llhttp, nghttp2, OpenSSL with
`node:crypto` and TLS, zlib with Brotli and Zstandard, the URL parser and
histograms, compiled from Node's sources by the repository's Zig. It is
optional and not built by `pnpm build`: without it `http`, `tls` and
`crypto` are the smaller stand-ins, `esm.ts` loads the modules, and `http2`,
`worker_threads`, `vm` contexts and the REPL are refused.

```sh
# The source of the Node that builds the page: lib/ and node.wasm are to be of one version.
node js/nodecompat/web/native/build.ts path/to/node-source vendor/nodecompat/node.wasm
```

`$NODECOMPAT_WASM` names another file. What a browser cannot do, also with it:

- A native promise's reactions are not seen: `AsyncLocalStorage` does not follow
  an `await`, and async_hooks have no promises.
- `gc()` of `--expose-gc` only invites a collection. No heap snapshots, CPU
  profiles, inspector or trace events.
- Memory has no limits, `resourceLimits` included, and a worker cannot see how
  much it uses: a program that takes all there is ends the page, not itself.
- What "What keeps a program from the host" says is about Node. Here the
  program is as free as any script in a worker of the page's origin is (what
  only browsers have is out of its sight, but that is for the sake of programs
  that look for it). `confined.js` and `internals.js` are not for a browser.
- `SHARE_ENV` gives a worker thread a copy of the environment.
- A thread that waits in `Atomics.wait()` and then calls `receiveMessageOnPort()`
  does not find a message with a `SharedArrayBuffer` or a port in it, nor one of more
  than 64 MB (1 MB at the first call): these come only between its turns.

### Synchronous file calls in browsers

A call like `fs.readFileSync()` goes from the program's worker over the page's
thread and the kernel's worker to the guest process, and back. Where the host
allows it (`nodeCommand({ direct })`) and the guest has more than one CPU and
`/dev/kwshm` (the SDK's `shm` option), one call after another goes through
memory that the program's worker and the guest process share instead, with
nobody to wake (`direct.ts` has the protocol). The first calls, those after a
pause of 0.5 ms and those after something else was sent go the old way.

**The worker then has all of the guest's memory, its kernel's too**, and a
program can get at what its worker has. The page allows it to root and to the
images' user, who has `sudo` without a password. Allow it to nobody else. It is
off by default, never on for worker threads, and not there on the CLI, where a
program is kept from what is the runtime's.

### Modules, `vm` and the REPL in browsers

With `node.wasm` they are Node's own (`lib/internal/modules`, `lib/vm.js`,
`lib/repl.js`), as on Node, with `module.register()`, `--experimental-loader`,
`--import`, TypeScript and `vm.SourceTextModule`. V8's part of them is not to be
had in a browser. It is made of `eval()` and of changes to the code
(`web/rewrite.ts`, with Node's acorn; lines stay where they are):

- `web/script.ts` is `internalBinding("contextify")`. A script runs in
  `with (global) with (scope)`, so a context has its own global object and
  variables, but **not its own `Array` or `Object`, and it isolates nothing**.
- `web/modulewrap.ts` is `internalBinding("module_wrap")`. A module is a
  generator: it stops after its exports are declared, so that cycles and hoisted
  functions work, and goes on when it is evaluated.
- `web/stack.ts` takes what is not the program's out of stack traces.
- A `timeout` of `vm`, and Ctrl+C with `breakOnSigint` or in the REPL, are seen in
  the loops of a script that was parsed for it, not in a function of the program's
  that it calls, nor in a long call of the engine's.
- `amaro.js`, which makes JavaScript of TypeScript, is a file of its own (3.8 MB),
  fetched by the first program that needs it.

What differs from Node: `microtaskMode: "afterEvaluate"` has no queue of its own;
`import()` in an `eval` by another name is not found; `Function.prototype.toString()`
of a function in a changed script shows the change; `import source` of WebAssembly has
no `AbstractModuleSource`; a program that deletes the iterator of arrays breaks parts
of this too. `NODECOMPAT_LOADER=own` selects the hand-written loader here as well.
