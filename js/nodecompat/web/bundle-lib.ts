// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Write what worker-web.ts loads: the running Node's lib/ sources, those that
// programs use (CORE) as lib.json and the others, fetched by the first that
// needs one, as lib-more.json; amaro.js, which takes the types out of
// TypeScript, for the first program that has some; and kwtls.bin, the guest's TLS client (kwtls.zig,
// built for aarch64 with $ZIG or the repository's Zig; without one the file
// is empty and TLS is not there).
//   node --expose-internals js/nodecompat/web/bundle-lib.ts OUTDIR

import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { CONSTANTS, HELP, OPTIONS } from "./lib.ts";
import { bindingsOf } from "./native/glue.ts";

const require = createRequire(import.meta.url);
const { internalBinding } = require("internal/test/binding");
const natives = internalBinding("builtins").natives as Record<string, string>;
// Of the vendored packages, what is loaded here: minimatch (path.matchesGlob), acorn (esm.ts, repl) and undici.
const sources = Object.fromEntries(Object.entries(natives).filter(([id]) => !id.startsWith("internal/deps/") || /^internal\/deps\/(minimatch|acorn|undici)\//.test(id)));
// Node's table of options, for options.ts: a module that bindings.ts asks for.
const { getCLIOptionsInfo, getCLIOptionsValues, getEnvOptionsInputType, getNamespaceOptionsInputType } = internalBinding("options");
const { options, aliases } = getCLIOptionsInfo() as { options: Map<string, { envVarSettings: number; type: number; defaultIsTrue: boolean; helpText?: string }>; aliases: Map<string, string[]> };
/** Whether Node takes it for the process alone, not for a worker of its own: the native object of one that is never started says so. */
const ofProcess = (name: string): boolean => {
	const w = new (internalBinding("worker").Worker)(null, null, [name], new Float64Array(4), false, false, "");
	w.messagePort?.close();
	return String(w.invalidExecArgv) === name;
};
const defaults = getCLIOptionsValues() as Record<string, unknown>;
sources[OPTIONS] = `module.exports = ${JSON.stringify({
	// (What options.ts reads of the help is here too: which is an old name for another.)
	options: [...options].map(([name, { envVarSettings, type, defaultIsTrue, helpText }]) => [name, { envVarSettings, type, defaultIsTrue, ...(helpText?.startsWith("Legacy alias for") && { helpText }) }]),
	aliases: [...aliases],
	defaults: Object.fromEntries([...options].filter(([name, { type }]) => type > 2 && defaults[name] !== undefined).map(([name]) => [name, defaults[name]])),
	env: getEnvOptionsInputType(),
	namespaces: [...getNamespaceOptionsInputType()],
	processOnly: [...options.keys()].filter((name) => name.startsWith("--") && ofProcess(name)),
})}`;
sources[HELP] = `module.exports = ${JSON.stringify(Object.fromEntries([...options].map(([name, { helpText }]) => [name, helpText])))}`;
// And the numbers and names in its bindings. (Those of node.wasm bring theirs; 'config' and the threads' are the platform's.)
const plain = (v: unknown, depth = 0): unknown => {
	if (v === null || ["number", "string", "boolean"].includes(typeof v)) return v;
	if (Array.isArray(v)) return v.every((x) => plain(x, depth + 1) !== undefined) ? v : undefined;
	if (typeof v !== "object" || depth > 4 || ![null, Object.prototype].includes(Object.getPrototypeOf(v))) return undefined;
	// (Some of the constants are not enumerable.)
	const all = Object.getOwnPropertyNames(v).map((k) => [k, plain((v as any)[k], depth + 1)]).filter(([, x]) => x !== undefined);
	return all.length ? Object.fromEntries(all) : undefined;
};
const constants: Record<string, unknown> = {};
for (const name of new Set(Object.entries(natives).flatMap(([id, source]) => (id.startsWith("internal/deps/") ? [] : [...source.matchAll(/internalBinding\('(\w+)'\)/g)].map((m) => m[1]!))))) {
	if (["builtins", "config", "crypto", "http2", "http_parser", "sqlite", "worker"].includes(name)) continue;
	try {
		constants[name] = plain(Object.fromEntries(Object.getOwnPropertyNames(internalBinding(name)).map((k) => [k, internalBinding(name)[k]])));
	} catch { /* this Node was built without it */ }
}
sources[CONSTANTS] = JSON.stringify(constants);
/**
 * What an empty program, ESLint, npm ci and test/nodecompat's file, process,
 * socket and HTTP scripts load. Only a matter of speed: a module that is not
 * here comes from lib-more.json.
 */
const CORE = new Set(`
_http_agent _http_client _http_common _http_incoming _http_outgoing _http_server assert async_hooks buffer child_process console crypto dgram
diagnostics_channel dns events fs fs/promises http internal/abort_controller internal/assert internal/assert/assertion_error
internal/assert/calltracker internal/assert/myers_diff internal/assert/utils internal/async_context_frame internal/async_hooks internal/blob
internal/bootstrap/realm internal/bootstrap/switches/does_own_process_state internal/bootstrap/switches/is_main_thread
internal/bootstrap/web/exposed-wildcard internal/bootstrap/web/exposed-window-or-worker internal/buffer internal/child_process
internal/child_process/serialization internal/console/constructor internal/console/global internal/constants internal/crypto/argon2
internal/crypto/certificate internal/crypto/cipher internal/crypto/diffiehellman internal/crypto/hash internal/crypto/hashnames internal/crypto/hkdf
internal/crypto/kem internal/crypto/keygen internal/crypto/keys internal/crypto/pbkdf2 internal/crypto/provider_mac internal/crypto/random
internal/crypto/scrypt internal/crypto/sig internal/crypto/util internal/crypto/x509 internal/data_url internal/deps/acorn/acorn/dist/acorn
internal/dgram internal/dns/callback_resolver internal/dns/utils internal/encoding internal/encoding/single-byte internal/encoding/util
internal/error_serdes internal/errors internal/errors/error_source internal/event_target internal/events/abort_listener internal/events/symbols
internal/file internal/fixed_queue internal/freelist internal/fs/dir internal/fs/promises internal/fs/read/context internal/fs/recursive_watch
internal/fs/rimraf internal/fs/streams internal/fs/utils internal/fs/watchers internal/heap_utils internal/http internal/linkedlist internal/locks
internal/main/eval_string internal/main/run_main_module internal/mime internal/modules/cjs/loader internal/modules/customization_hooks
internal/modules/esm/assert internal/modules/esm/get_format internal/modules/esm/load internal/modules/esm/loader internal/modules/esm/module_job
internal/modules/esm/module_map internal/modules/esm/resolve internal/modules/esm/translators internal/modules/esm/utils internal/modules/helpers
internal/modules/package_json_reader internal/modules/package_map internal/modules/run_main internal/modules/typescript internal/net internal/options
internal/per_context/primordials internal/perf/event_loop_utilization internal/perf/nodetiming internal/perf/observe internal/perf/performance_entry
internal/perf/utils internal/priority_queue internal/process/execution internal/process/per_thread internal/process/permission
internal/process/promises internal/process/signal internal/process/task_queues internal/process/worker_thread_only internal/promise_hooks
internal/querystring internal/readline/callbacks internal/readline/emitKeypressEvents internal/readline/interface internal/readline/promises
internal/readline/utils internal/repl/history internal/socket_list internal/source_map/source_map internal/source_map/source_map_cache
internal/stream_base_commons internal/streams/add-abort-signal internal/streams/compose internal/streams/destroy internal/streams/duplex
internal/streams/duplexpair internal/streams/end-of-stream internal/streams/fast-utf8-stream internal/streams/from internal/streams/lazy_transform
internal/streams/legacy internal/streams/operators internal/streams/passthrough internal/streams/pipeline internal/streams/readable
internal/streams/state internal/streams/transform internal/streams/utils internal/streams/writable internal/timers internal/url internal/util
internal/util/colors internal/util/debuglog internal/util/inspect internal/util/types internal/v8/startup_snapshot internal/validators internal/vm
internal/vm/module internal/webidl internal/worker internal/worker/io internal/worker/js_transferable internal/worker/messaging ${CONSTANTS}
${OPTIONS} module net os path querystring readline readline/promises stream stream/promises string_decoder timers url util util/types v8
worker_threads zlib
`.trim().split(/\s+/));
const out = process.argv[2];
if (!out) throw new Error("usage: bundle-lib.ts OUTDIR");

function buildTls(): Uint8Array {
	const vendored = path.resolve(import.meta.dirname, "../../../vendor/toolchain/zig-dl/zig-x86_64-linux-0.16.0/zig");
	const zig = process.env.ZIG || (existsSync(vendored) ? vendored : "zig");
	const dir = mkdtempSync(path.join(tmpdir(), "kwtls-"));
	try {
		const bin = path.join(dir, "kwtls");
		execFileSync(zig, ["build-exe", path.join(import.meta.dirname, "kwtls.zig"), "-target", "aarch64-linux-musl", "-mcpu=generic+aes+sha2",
			"-O", "ReleaseFast", "-fstrip", `-femit-bin=${bin}`], { stdio: ["ignore", "ignore", "pipe"] });
		return readFileSync(bin);
	} catch (e) {
		console.error(`[nodecompat] built without TLS: ${(e as Error).message.split("\n")[0]}`);
		return new Uint8Array(0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const part = (core: boolean) => Object.fromEntries(Object.entries(sources).filter(([id]) => CORE.has(id) === core));
const more = part(false);
// Node's C++, where it was built (native/build.ts); it is of one version of Node, and lib/ is to be of the same.
const wasm = process.env.NODECOMPAT_WASM ?? path.resolve(import.meta.dirname, "../../../vendor/nodecompat/node.wasm");
const native = existsSync(wasm) ? readFileSync(wasm) : new Uint8Array(0);
const names = native.length ? bindingsOf(new WebAssembly.Module(native)) : [];
writeFileSync(path.join(out, "lib.json"), JSON.stringify({ version: process.version, versions: process.versions, config: process.config, native: names, sources: part(true), more: Object.keys(more) }));
writeFileSync(path.join(out, "node.wasm"), native);
writeFileSync(path.join(out, "lib-more.json"), JSON.stringify(more));
writeFileSync(path.join(out, "amaro.js"), natives["internal/deps/amaro/dist/index"] ?? "");
writeFileSync(path.join(out, "kwtls.bin"), buildTls());
