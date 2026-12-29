// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Write what worker-web.ts loads: the running Node's lib/ sources, those that
// programs use (CORE) as lib.json and the others, fetched by the first that
// needs one, as lib-more.json; and kwtls.bin, the guest's TLS client (kwtls.zig,
// built for aarch64 with $ZIG or the repository's Zig; without one the file
// is empty and TLS is not there).
//   node --expose-internals js/nodecompat/web/bundle-lib.ts OUTDIR

import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { OPTIONS } from "./lib.ts";

const require = createRequire(import.meta.url);
const { internalBinding } = require("internal/test/binding");
const natives = internalBinding("builtins").natives as Record<string, string>;
// Of the vendored packages, what is loaded here: minimatch (path.matchesGlob) and acorn (esm.ts, repl).
const sources = Object.fromEntries(Object.entries(natives).filter(([id]) => !id.startsWith("internal/deps/") || /^internal\/deps\/(minimatch|acorn)\//.test(id)));
// Node's table of options, for options.ts: a module that bindings.ts asks for.
const { getCLIOptionsInfo, getCLIOptionsValues, getEnvOptionsInputType, getNamespaceOptionsInputType } = internalBinding("options");
const { options, aliases } = getCLIOptionsInfo() as { options: Map<string, { envVarSettings: number; type: number; defaultIsTrue: boolean }>; aliases: Map<string, string[]> };
const defaults = getCLIOptionsValues() as Record<string, unknown>;
sources[OPTIONS] = `module.exports = ${JSON.stringify({
	options: [...options].map(([name, { envVarSettings, type, defaultIsTrue }]) => [name, { envVarSettings, type, defaultIsTrue }]),
	aliases: [...aliases],
	defaults: Object.fromEntries([...options].filter(([name, { type }]) => type > 2 && defaults[name] !== undefined).map(([name]) => [name, defaults[name]])),
	env: getEnvOptionsInputType(),
	namespaces: [...getNamespaceOptionsInputType()],
})}`;
/**
 * What an empty program, ESLint, npm ci and test/nodecompat's file, process,
 * socket and HTTP scripts load. Only a matter of speed: a module that is not
 * here comes from lib-more.json.
 */
const CORE = new Set(`
_http_server assert async_hooks buffer child_process console diagnostics_channel events fs fs/promises internal/abort_controller internal/assert
internal/assert/assertion_error internal/assert/calltracker internal/assert/myers_diff internal/assert/utils internal/async_context_frame
internal/async_hooks internal/blob internal/buffer internal/child_process internal/child_process/serialization internal/console/constructor
internal/console/global internal/constants internal/data_url internal/deps/acorn/acorn/dist/acorn internal/encoding internal/encoding/single-byte
internal/encoding/util internal/errors internal/errors/error_source internal/event_target internal/events/abort_listener internal/events/symbols
internal/file internal/fixed_queue internal/fs/dir internal/fs/promises internal/fs/read/context internal/fs/recursive_watch internal/fs/rimraf
internal/fs/streams internal/fs/utils internal/fs/watchers internal/heap_utils internal/linkedlist internal/mime internal/net internal/options ${OPTIONS}
internal/per_context/primordials internal/perf/utils internal/priority_queue internal/process/per_thread internal/process/permission
internal/process/promises internal/process/task_queues internal/promise_hooks internal/querystring internal/readline/callbacks internal/readline/emitKeypressEvents
internal/readline/interface internal/readline/promises internal/readline/utils internal/repl/history internal/socket_list
internal/source_map/source_map_cache internal/stream_base_commons internal/streams/add-abort-signal internal/streams/compose internal/streams/destroy internal/streams/duplex
internal/streams/duplexpair internal/streams/end-of-stream internal/streams/from internal/streams/legacy internal/streams/operators
internal/streams/passthrough internal/streams/pipeline internal/streams/readable internal/streams/state internal/streams/transform
internal/streams/utils internal/streams/writable internal/timers internal/url internal/util internal/util/colors internal/util/debuglog
internal/util/inspect internal/util/types internal/v8/startup_snapshot internal/validators internal/webidl internal/worker/js_transferable os path
querystring readline readline/promises stream stream/promises string_decoder timers url util util/types v8 zlib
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
writeFileSync(path.join(out, "lib.json"), JSON.stringify({ version: process.version, versions: process.versions, sources: part(true), more: Object.keys(more) }));
writeFileSync(path.join(out, "lib-more.json"), JSON.stringify(more));
writeFileSync(path.join(out, "kwtls.bin"), buildTls());
