// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// What Node has in C++, for browsers: Node's own sources (http_parser,
// http2, crypto, TLS, with llhttp, nghttp2 and OpenSSL under them) compiled to
// WebAssembly by the repository's Zig. V8's interface, which they are written
// for, is shim/v8.h here, on the JavaScript of glue.ts; files in shim/ stand
// in for the sources of the same name.
//   node js/nodecompat/web/native/build.ts NODE_SOURCE OUT.wasm

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";

const here = import.meta.dirname;
const repo = path.resolve(here, "../../../..");

interface Unit {
	file: string;
	flags: string[];
}

/** Shared memory: what C++ and lib/ both look at (AliasedBuffer) are typed arrays of it, which a growing memory of the other kind would take away. */
const TARGET = ["-target", "wasm32-wasi", "-mcpu=generic+atomics+bulk_memory+mutable_globals+nontrapping_fptoint+sign_ext+simd128"];
const COMMON = [...TARGET, "-O2", "-g0", "-fno-sanitize=all", "-w", "-ffunction-sections", "-fdata-sections", "-D_WASI_EMULATED_SIGNAL", "-D_WASI_EMULATED_GETPID", "-D_WASI_EMULATED_PROCESS_CLOCKS", "-D_WASI_EMULATED_MMAN"];

/** Changes to Node's sources, by file: [text, instead], or from a text to before another. */
const PATCHES: Record<string, ([string, string] | { cut: string; to?: string; put?: string })[]> = {
	"util.cc": [
		{ cut: "std::string GetProcessTitle(", to: "void ThrowErrStringTooLong(" },
		{ cut: "Local<String> UnionBytes::ToStringChecked(", to: "RAIIIsolateWithoutEntering::RAIIIsolateWithoutEntering(" },
		["#include \"node_v8_platform-inl.h\"", "#include \"node_union_bytes.h\""],
		{ cut: "double GetCurrentTimeInMicroseconds()", to: "Local<v8::FunctionTemplate> NewFunctionTemplate(" },
		{ cut: "RAIIIsolateWithoutEntering::RAIIIsolateWithoutEntering(", to: "std::string DetermineSpecificErrorType(" },
		{ cut: "v8::Maybe<int32_t> GetValidatedFd(", put: "}  // namespace node\n" },
	],
	// JavaScript's buffers are not the module's memory: what is read is copied in (the view's bytes alone) and what is written copied out.
	"util.h": [["static_cast<char*>(name->Buffer()->Data()) + name##_offset;", "static_cast<char*>(name->Contents());"]],
	"util-inl.h": [["auto buf_data = abv->Buffer()->Data();\n    data_ = buf_data != nullptr ? static_cast<T*>(buf_data) + abv->ByteOffset()\n                                : stack_storage_;", "data_ = static_cast<T*>(abv->Contents());"]],
	"crypto/crypto_util.h": [["offset_ = view->ByteOffset();\n      length_ = view->ByteLength();\n      data_ = view->Buffer()->Data();", "offset_ = 0;\n      length_ = view->ByteLength();\n      data_ = view->Contents();"],
		// A job is made by one call and run by another: the memory lent to the first is gone by then.
		["    return ByteSource::Foreign(data(), size());\n  }\n\n  inline ByteSource ToCopy() const {", "    return ToCopy();\n  }\n\n  inline ByteSource ToCopy() const {"],
		// (So that no source writes to what is only a copy.)
		["  inline T* data() {\n    // Ideally, these would return nullptr if IsEmpty() or length_ is zero,\n    // but some of the openssl API react badly if given a nullptr even when\n    // length is zero, so we have to return something.\n    if (empty()) return &buf;\n    return reinterpret_cast<T*>(data_) + offset_;\n  }\n", ""]],
	"crypto/crypto_random.h": [["  unsigned char* buffer;\n  size_t size;", "  std::shared_ptr<v8::Global<v8::Value>> target;\n  size_t offset;\n  std::shared_ptr<unsigned char[]> buffer;\n  size_t size;"]],
	"crypto/crypto_random.cc": [
		["Environment* env, const RandomBytesConfig& params, ByteSource* unused) {", "Environment* env, const RandomBytesConfig& params, ByteSource* unused) {\n  kw::buffer_write(params.target->id(), params.offset, params.buffer.get(), params.size);"],
		["  ArrayBufferOrViewContents<unsigned char> in(args[offset]);\n\n  const uint32_t byte_offset", "  const uint32_t byte_offset"],
		["  CHECK_LE(byte_offset + size, in.size());  // Bounds check.\n\n  params->buffer = in.data() + byte_offset;", "  CHECK_LE(byte_offset + size, kw::buffer_length(args[offset].id()));  // Bounds check.\n\n  params->target = std::make_shared<v8::Global<v8::Value>>(args.GetIsolate(), args[offset]);\n  params->offset = byte_offset;\n  params->buffer = std::shared_ptr<unsigned char[]>(new unsigned char[size + 1]);"],
		["  if (ncrypto::CSPRNG(in.data() + byte_offset, size)) {", "  auto* filled = static_cast<unsigned char*>(kw::Borrow(size));\n  if (ncrypto::CSPRNG(filled, size)) {\n    kw::buffer_write(args[0].id(), byte_offset, filled, size);"],
		["  ArrayBufferOrViewContents<unsigned char> in(args[0]);\n\n  const uint32_t byte_offset", "  const uint32_t byte_offset"],
		["  CHECK_LE(byte_offset + size, in.size());    // Bounds check.", "  CHECK_LE(byte_offset + size, kw::buffer_length(args[0].id()));"],
		["ncrypto::CSPRNG(params.buffer, params.size)", "ncrypto::CSPRNG(params.buffer.get(), params.size)"],
	],
	"crypto/crypto_dh.cc": [["reinterpret_cast<uint8_t*>(arg0.data())", "reinterpret_cast<const uint8_t*>(arg0.data())"], ["reinterpret_cast<uint8_t*>(arg1.data())", "reinterpret_cast<const uint8_t*>(arg1.data())"]],
	"crypto/crypto_tls.cc": [
		["  char* data = Buffer::Data(line_bf);\n  data[size] = '\\n';", "  kw::buffer_write(line_bf.id(), size, \"\\n\", 1);"],
		["      reinterpret_cast<unsigned char*>(Buffer::Data(session));\n\n  CHECK_EQ(i2d_SSL_SESSION(sess, &session_data), size);", "      static_cast<unsigned char*>(kw::Borrow(size));\n\n  CHECK_EQ(i2d_SSL_SESSION(sess, &session_data), size);\n  kw::buffer_write(session.id(), 0, session_data - size, size);"],
	],
	"crypto/crypto_context.cc": [
		// There is no other thread: they are loaded when they are needed.
		["  Environment* env = Environment::GetCurrent(args);\n  const bool use_system_ca = env != nullptr", "  if (true) return;\n  Environment* env = Environment::GetCurrent(args);\n  const bool use_system_ca = env != nullptr"],
		["#include \"crypto/crypto_context.h\"", "#include <sys/stat.h>\n#include \"crypto/crypto_context.h\""],
		["memcpy(Buffer::Data(buff), ", "kw::buffer_write(buff.id(), 0, "],
		["memcpy(Buffer::Data(buff) + 16, ", "kw::buffer_write(buff.id(), 16, "],
		["memcpy(Buffer::Data(buff) + 32, ", "kw::buffer_write(buff.id(), 32, "],
		["reinterpret_cast<unsigned char*>(\n      Buffer::Data(buff));\n  i2d_X509(cert, &serialized);", "static_cast<unsigned char*>(kw::Borrow(size));\n  i2d_X509(cert, &serialized);\n  kw::buffer_write(buff.id(), 0, serialized - size, size);"],
	],
	// A write that goes on after the call keeps the copies of its buffers.
	"stream_base.cc": [
		["  size_t storage_size = 0;\n  size_t offset;", "  const size_t mark = kw::Mark();\n  size_t storage_size = 0;\n  size_t offset;"],
		["  StreamWriteResult res = Write(*bufs, count, nullptr, req_wrap_obj);\n  if (res.wrap != nullptr && storage_size > 0)\n    res.wrap->SetBackingStore(std::move(bs));", "  StreamWriteResult res = Write(*bufs, count, nullptr, req_wrap_obj);\n  if (res.wrap != nullptr)\n    res.wrap->SetBackingStore(kw::Take(mark, std::move(bs)));"],
		["  buf.base = Buffer::Data(args[1]);", "  const size_t mark = kw::Mark();\n  buf.base = Buffer::Data(args[1]);"],
		["  StreamWriteResult res = Write(&buf, 1, send_handle, req_wrap_obj);\n  return", "  StreamWriteResult res = Write(&buf, 1, send_handle, req_wrap_obj);\n  if (res.wrap != nullptr) res.wrap->SetBackingStore(kw::Take(mark, nullptr));\n  return"],
		["uv_buf_init(Buffer::Data(args[0]), Buffer::Length(args[0]))", "uv_buf_init(kw::Pin(args[0]), Buffer::Length(args[0]))"],
		["  CHECK_EQ(buf.base, buffer_.base);\n", "  CHECK_EQ(buf.base, buffer_.base);\n  if (nread > 0) kw::PinnedRead(buffer_.base, nread);\n"],
		["    buffer_.base = Buffer::Data(next_buf_v);", "    kw::Unpin(buffer_.base);\n    buffer_.base = kw::Pin(next_buf_v);"],
	],
	"stream_base.h": [["  void OnStreamDestroy() override { delete this; }\n\n  explicit CustomBufferJSListener", "  void OnStreamDestroy() override { kw::Unpin(buffer_.base); delete this; }\n\n  explicit CustomBufferJSListener"]],
	"crypto/crypto_util.cc": [
		["std::shared_ptr<BackingStore> store = ArrayBuffer::NewBackingStore(", "std::unique_ptr<BackingStore> store = ArrayBuffer::NewBackingStore("],
		["ArrayBuffer::New(env->isolate(), store);", "ArrayBuffer::New(env->isolate(), std::move(store));"],
	],
	"node_http2.cc": [
		["ArrayBuffer::New(env->isolate(),\n                          std::move(session->stream_buf_allocation_));", "ArrayBuffer::CopyOf(*session->stream_buf_allocation_);"],
		["  AliasedUint32Array& observers = env->performance_state()->observers;\n  return observers[performance::NODE_PERFORMANCE_ENTRY_TYPE_HTTP2] != 0;", "  return kw_perf_observed(performance::NODE_PERFORMANCE_ENTRY_TYPE_HTTP2);"]],
	// What it writes to is copied out after the work; the input, which many writes can go through, is copied in once.
	"node_zlib.cc": [
		["uint32_t* write_result = static_cast<uint32_t*>(ab->Data());", "Local<Value> write_result = array;"],
		["uint32_t* write_result = reinterpret_cast<uint32_t*>(Buffer::Data(args[1]));", "Local<Value> write_result = args[1];"],
		["uint32_t* write_result = reinterpret_cast<uint32_t*>(Buffer::Data(args[2]));", "Local<Value> write_result = args[2];"],
		["void InitStream(uint32_t* write_result, Local<Function> write_js_callback) {\n    write_result_ = write_result;", "void InitStream(Local<Value> write_result, Local<Function> write_js_callback) {\n    write_result_.Reset(AsyncWrap::env()->isolate(), write_result);"],
		["        ThreadPoolWork(env, \"zlib\"),\n        write_result_(nullptr) {", "        ThreadPoolWork(env, \"zlib\") {"],
		["  uint32_t* write_result_ = nullptr;\n", `  v8::Global<Value> write_result_, in_view_, out_view_;
  std::vector<char> in_copy_, out_copy_;
  uint32_t in_at_ = 0, in_left_ = 0, out_at_ = 0;

  const char* Read(Local<Value> view, uint32_t at, uint32_t n) {
    if (n == 0 || in_left_ != n || in_at_ != at || !(in_view_ == view)) {
      in_view_.Reset(AsyncWrap::env()->isolate(), view);
      in_copy_.resize(n + 1);
      if (n) kw::buffer_read(view.id(), at, in_copy_.data(), n);
      in_at_ = at;
      in_left_ = n;
    }
    return in_copy_.data() + in_copy_.size() - 1 - n;
  }
`],
		["      in = Buffer::Data(in_buf) + in_off;\n", ""],
		["    out = Buffer::Data(out_buf) + out_off;\n", ""],
		["    ctx->Write<async>(flush, in, in_len, out, out_len);", `    if (!args[1]->IsNull()) in = ctx->Read(args[1], in_off, in_len);
    ctx->out_view_.Reset(env->isolate(), args[4]);
    ctx->out_at_ = out_off;
    ctx->out_copy_.resize(out_len);
    out = ctx->out_copy_.data();
    ctx->Write<async>(flush, in, in_len, out, out_len);`],
		["    ctx_.GetAfterWriteOffsets(&write_result_[1], &write_result_[0]);", `    uint32_t result[2];
    ctx_.GetAfterWriteOffsets(&result[1], &result[0]);
    kw::buffer_write(write_result_.id(), 0, result, sizeof(result));
    kw::buffer_write(out_view_.id(), out_at_, out_copy_.data(), out_copy_.size() - result[0]);
    out_view_.Reset();
    in_at_ += in_left_ - result[1];
    if (!(in_left_ = result[1])) in_view_.Reset();`],
	],
	"histogram.cc": [
		["static_cast<const char*>(backing->Data()) + input->ByteOffset());", "static_cast<const char*>(backing->Data()));"],
		["static_cast<char*>(backing->Data()) + input->ByteOffset());", "static_cast<char*>(backing->Data()));"],
		["static_cast<const uint8_t*>(backing->Data()) + input->ByteOffset();", "static_cast<const uint8_t*>(backing->Data());"],
		["auto backing = input->Buffer()->GetBackingStore();", "auto backing = input->CopyOfContents();"],
	],
	"node_blob.cc": [
		["#include \"node_file.h\"\n", ""],
		["std::shared_ptr<BackingStore> store = ArrayBuffer::NewBackingStore(", "std::unique_ptr<BackingStore> store = ArrayBuffer::NewBackingStore("],
		["ArrayBuffer::New(env->isolate(), store)", "ArrayBuffer::New(env->isolate(), std::move(store))"],
	],
	// (Files are the guest's: guestfs.ts reads those of fs.openAsBlob().)
	"dataqueue/queue.cc": [
		{ cut: "// An FdEntry reads from a file descriptor.", to: "}  // namespace\n" },
		["  return FdEntry::Create(env, path, status);", "  *status = UV_ENOSYS;\n  return nullptr;"],
		["#include <node_file-inl.h>\n", ""],
	],
	"dataqueue/queue.h": [["#include <node_file.h>\n", ""]],
	"node_url.cc": [["#include \"node_metadata.h\"\n", ""], ["std::string(per_process::metadata.platform)", "std::string(\"linux\")"]],
	"node_url_pattern.cc": [["#include \"node_mem-inl.h\"\n", "#include \"node_external_reference.h\"\n"]],
	// What both sides see is in the module's memory.
	"aliased_buffer-inl.h": [
		["v8::Local<v8::ArrayBuffer> ab = v8::ArrayBuffer::New(isolate_, size_in_bytes);\n  buffer_ = static_cast<NativeT*>(ab->Data());", "v8::Local<v8::ArrayBuffer> ab = v8::ArrayBuffer::Shared(reinterpret_cast<void**>(&buffer_), size_in_bytes);"],
		{ cut: "AliasedBufferIndex AliasedBufferBase<NativeT, V8T>::Serialize(", to: "template <typename NativeT, typename V8T>\nAliasedBufferBase<NativeT, V8T>& ", put: "AliasedBufferIndex AliasedBufferBase<NativeT, V8T>::Serialize(v8::Local<v8::Context>, v8::SnapshotCreator*) { return 0; }\n" },
	],
};

/** The strings in the list `name` of a .gypi file. */
function gypList(file: string, name: string): string[] {
	const text = readFileSync(file, "utf8").replace(/#.*/g, "");
	const list = new RegExp(`'${name}': \\[([^\\]]*)\\]`).exec(text);
	if (!list) throw new Error(`${file}: no ${name}`);
	return [...list[1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
}

function openssl(src: string): Unit[] {
	const dir = path.join(src, "deps/openssl"), arch = path.join(dir, "config/archs/linux-elf/no-asm");
	const gypi = path.join(arch, "openssl.gypi");
	const include = [here + "/shim/libc", arch, `${arch}/include`, `${arch}/crypto`, `${arch}/crypto/include/internal`, `${arch}/providers/common/include`,
		...["", "include", "crypto", "crypto/include", "crypto/modes", "crypto/ec/curve448", "crypto/ec/curve448/arch_32", "providers/common/include", "providers/fips/include", "providers/implementations/include"].map((d) => path.join(dir, "openssl", d)), path.join(dir, "config")];
	const flags = [...COMMON, "-DNDEBUG", "-DL_ENDIAN", "-DOPENSSL_BUILDING_OPENSSL", "-DOPENSSL_NO_ASM", "-DOPENSSL_NO_HW", "-DOPENSSL_API_COMPAT=0x10100001L", "-DOPENSSLDIR=\"/etc/ssl\"", "-DENGINESDIR=\"/dev/null\"", "-DMODULESDIR=\"/dev/null\"", "-DSTATIC_LEGACY",
		"-DOPENSSL_NO_SECURE_MEMORY", "-DOPENSSL_NO_AFALGENG", "-DOPENSSL_NO_UI_CONSOLE", "-DOPENSSL_NO_DSO", "-DOPENSSL_NO_BROTLI", "-DOPENSSL_NO_ZSTD", "-DOPENSSL_NO_ZLIB", "-DOPENSSL_NO_DEFAULT_THREAD_POOL", "-include", "guest-libc.h", ...include.map((d) => `-I${d}`)];
	return [...new Set([...gypList(gypi, "openssl_sources"), ...gypList(gypi, "openssl_sources_linux-elf")])].filter((f) => f.endsWith(".c")).map((f) => ({ file: path.join(dir, f), flags }));
}

const zigPath = () => process.env.ZIG || [`${repo}/vendor/toolchain/zig-x86_64-linux-0.16.0/zig`, `${repo}/vendor/toolchain/zig-dl/zig-x86_64-linux-0.16.0/zig`].find((f) => existsSync(f)) || "zig";
const run = (args: string[]) => new Promise<string>((ok) => execFile(zigPath(), args, { maxBuffer: 1 << 26 }, (e, _out, err) => ok(e ? err || String(e) : "")));

/** Compile all; the objects, and what failed. */
async function compile(units: Unit[], src: string, out: string): Promise<{ objects: string[]; failed: [string, string][] }> {
	const objects: string[] = [], failed: [string, string][] = [];
	let next = 0;
	await Promise.all(Array.from({ length: Math.max(1, Math.min(units.length, availableParallelism() - 2)) }, async () => {
		for (let u; (u = units[next++]); ) {
			const o = path.join(out, `${path.relative(src, u.file).replace(/[^\w.-]/g, "_")}.o`);
			objects.push(o);
			if (fresh(o, u.flags)) continue;
			const e = await run([/\.(cc|cpp)$/.test(u.file) ? "c++" : "cc", ...u.flags, "-MD", "-MF", `${o}.d`, "-c", u.file, "-o", o]);
			if (e) failed.push([path.relative(src, u.file), e]), rmSync(o, { force: true });
			else writeFileSync(`${o}.flags`, u.flags.join("\n"));
		}
	}));
	return { objects, failed };
}
const times = new Map<string, number>();
const mtime = (f: string) => {
	let t = times.get(f);
	if (t === undefined) times.set(f, (t = statSync(f, { throwIfNoEntry: false })?.mtimeMs ?? Infinity));
	return t;
};
/** Whether an object was made with these flags from what is there now. */
function fresh(o: string, flags: string[]): boolean {
	if (!existsSync(o) || !existsSync(`${o}.flags`) || readFileSync(`${o}.flags`, "utf8") !== flags.join("\n")) return false;
	const made = statSync(o).mtimeMs;
	return readFileSync(`${o}.d`, "utf8").replace(/^[^:]*:/, "").split(/\s+|\\\n/).every((f) => !f || f === "\\" || mtime(f) < made);
}

const [src, out] = process.argv.slice(2).map((p) => path.resolve(p));
if (!src || !out) throw new Error("usage: build.ts NODE_SOURCE OUT.wasm");
const work = path.dirname(out), objs = `${work}/obj`, tree = `${work}/src`;

/** Node's src/ with the files of shim/node over it, and the few lines changed that PATCHES says. */
function overlay(): void {
	const put = (to: string, text: string) => {
		if (existsSync(to) && readFileSync(to, "utf8") === text) return;
		mkdirSync(path.dirname(to), { recursive: true });
		writeFileSync(to, text);
	};
	const names = new Set<string>();
	const own = new Set(readdirSync(`${here}/shim/node`, { recursive: true }).map(String));
	for (const f of [...readdirSync(`${src}/src`), ...["crypto", "api", "dataqueue"].flatMap((d) => readdirSync(`${src}/src/${d}`).map((f) => `${d}/${f}`))].filter((f) => /\.(h|cc)$/.test(f) && !own.has(f))) {
		let text = readFileSync(`${src}/src/${f}`, "utf8");
		for (const p of PATCHES[f] ?? []) {
			const from = Array.isArray(p) ? p[0] : p.cut, at = text.indexOf(from), end = Array.isArray(p) || !p.to ? undefined : text.indexOf(p.to, at);
			if (at < 0 || end === -1) throw new Error(`${f} has changed: no ${JSON.stringify(from)}`);
			text = Array.isArray(p) ? text.replaceAll(from, () => p[1]) : text.slice(0, at) + (p.put ?? "") + (end === undefined ? "" : text.slice(end));
		}
		put(`${tree}/${f}`, text);
		names.add(f);
	}
	// Of node_perf.cc only what makes histograms: the rest is JavaScript's (bindings.ts).
	const perf = readFileSync(`${src}/src/node_perf.cc`, "utf8"), create = perf.indexOf("void CreateELDHistogram(");
	put(`${tree}/perf_histogram.cc`, `#include "histogram-inl.h"\n#include "node_perf.h"\n#include "tracing/trace_event.h"\nnamespace node {\nusing namespace v8;
${perf.slice(create, perf.indexOf("void MarkBootstrapComplete(", create))}
void InitializeHistograms(IsolateData* data, Local<ObjectTemplate> target) {
  HistogramBase::Initialize(data, target);
  SlidingWindowHistogram::Initialize(data, target);
  SetMethod(data->isolate(), target, "createELDHistogram", CreateELDHistogram);
}
void InitializeHistogramContext(Local<Object>, Local<Value>, Local<Context>, void*) {}
}\nNODE_BINDING_PER_ISOLATE_INIT(histogram, node::InitializeHistograms)\nNODE_BINDING_CONTEXT_AWARE_INTERNAL(histogram, node::InitializeHistogramContext)\n`);
	names.add("perf_histogram.cc");
	for (const f of own) if (/\.(h|cc)$/.test(f)) put(`${tree}/${f}`, readFileSync(`${here}/shim/node/${f}`, "utf8")), names.add(f);
	// (Out of its own directory, whose uv-common.h it would find.)
	const common = readFileSync(`${src}/deps/uv/src/uv-common.c`, "utf8");
	put(`${tree}/uv-inet.c`, `${readFileSync(`${src}/deps/uv/src/inet.c`, "utf8")}
#define if_nametoindex(name) 0
${common.slice(common.indexOf("int uv_ip4_addr("), common.indexOf("int uv_ip4_name("))}`);
	for (const f of readdirSync(tree, { recursive: true }).map(String)) if (/\.(h|cc)$/.test(f) && !names.has(f)) rmSync(`${tree}/${f}`);
}

const DEPS_C = {
	llhttp: { files: ["src/llhttp.c", "src/api.c", "src/http.c"], flags: ["-Iinclude"] },
	nghttp2: { files: gypList(`${src}/deps/nghttp2/nghttp2.gyp`, "nghttp2_sources"), flags: ["-Ilib/includes", "-DBUILDING_NGHTTP2", "-DNGHTTP2_STATICLIB", "-DHAVE_CONFIG_H", "-D_U_="] },
	ada: { files: ["ada.cpp"], flags: [] },
	merve: { files: ["merve.cpp"], flags: [] },
	brotli: { files: gypList(`${src}/deps/brotli/brotli.gyp`, "brotli_sources"), flags: ["-Ic/include"] },
	histogram: { files: ["src/hdr_histogram.c"], flags: ["-Isrc", "-Iinclude"] },
	zlib: { files: ["adler32", "compress", "crc32", "deflate", "infback", "inffast", "inflate", "inftrees", "trees", "uncompr", "zutil"].map((f) => `${f}.c`), flags: ["-I.", "-DCPU_NO_SIMD", "-DHAVE_HIDDEN"] },
	zstd: { files: gypList(`${src}/deps/zstd/zstd.gyp`, "zstd_sources"), flags: ["-Ilib", "-DXXH_NAMESPACE=ZSTD_", "-DZSTD_DISABLE_ASM"] },
};
const units: Unit[] = [...openssl(src)];
for (const [dep, { files, flags }] of Object.entries(DEPS_C))
	units.push(...files.map((f) => ({ file: `${src}/deps/${dep}/${f}`, flags: [...COMMON, ...(f.endsWith(".cpp") ? ["-std=c++20", "-fno-exceptions", "-fno-rtti"] : []), ...flags.map((x) => x.replace(/^-I/, `-I${src}/deps/${dep}/`))] })));
/** Node's own that are compiled as they are. */
const NODE = ["api/encoding", "api/exceptions", "async_wrap", "base_object", "js_stream", "node_cjs_lexer", "node_crypto", "node_http2", "node_http_parser", "stream_base", "string_bytes", "util", "shim",
	"dataqueue/queue", "handle_wrap", "histogram", "node_blob", "node_sockaddr", "node_url", "node_url_pattern", "node_zlib", "perf_histogram", "stream_pipe"];
const CRYPTO = readdirSync(`${src}/src/crypto`).filter((f) => f.endsWith(".cc")).map((f) => `crypto/${f.slice(0, -3)}`);
const CXX = [...COMMON, "-std=c++20", "-fno-exceptions", "-fno-rtti", "-fno-strict-aliasing", "-fno-delete-null-pointer-checks", "-fno-threadsafe-statics", "-DNODE_WANT_INTERNALS=1", "-DHAVE_OPENSSL=1", "-DOPENSSL_NO_QUIC=1", "-DHAVE_INSPECTOR=0", "-DNODE_ARCH=\"arm64\"", "-DNODE_PLATFORM=\"linux\"", "-D__POSIX__", "-DNGHTTP2_STATICLIB",
	"-DNCRYPTO_BSSL_LIBDECREPIT_MISSING=1", "-DOPENSSL_API_COMPAT=30000", "-DOPENSSL_NO_ENGINE", ...[`${here}/shim/libc`, `${here}/shim/v8`, tree, `${src}/deps/llhttp/include`, `${src}/deps/nghttp2/lib/includes`, `${src}/deps/ncrypto`, `${src}/deps/nbytes/include`, `${src}/deps/v8/third_party/simdutf`, `${src}/deps/zlib`,
		`${src}/deps/ada`, `${src}/deps/merve`, `${src}/deps/brotli/c/include`, `${src}/deps/histogram/include`, `${src}/deps/zstd/lib`,
		`${src}/deps/openssl/config/archs/linux-elf/no-asm/include`, `${src}/deps/openssl/openssl/include`].map((d) => `-I${d}`)];
const cxx = (f: string): Unit => ({ file: f, flags: CXX });

mkdirSync(objs, { recursive: true });
overlay();
units.push(...[...NODE, ...CRYPTO].filter((f) => existsSync(`${tree}/${f}.cc`)).map((f) => cxx(`${tree}/${f}.cc`)));
for (const f of ["ncrypto/ncrypto.cc", "nbytes/src/nbytes.cpp", "v8/third_party/simdutf/simdutf.cpp"]) units.push(cxx(`${src}/deps/${f}`));
units.push({ file: `${tree}/uv-inet.c`, flags: [...COMMON, `-I${here}/shim/libc`, `-I${here}/shim/node`] });
const only = process.env.ONLY && new RegExp(process.env.ONLY);
const started = Date.now();
const { objects, failed } = await compile(only ? units.filter((u) => only.test(u.file)) : units, src, objs);
console.error(`${objects.length} objects, ${failed.length} failed, ${((Date.now() - started) / 1000).toFixed(1)} s`);
const said = new Set<string>();
for (const [f, e] of failed.slice(0, Number(process.env.SHOW ?? 12))) {
	const lines = (e.split("\n").filter((l) => /error:/.test(l)).slice(0, Number(process.env.LINES ?? 4)) || [e.slice(0, 400)]).map((l) => l.replace(/^.*\/(?=[\w-]+\.\w+:\d)/, "")).filter((l) => !said.has(l) && said.add(l));
	console.error(`== ${path.basename(f)}${lines.map((l) => `\n${l}`).join("")}`);
}
if (failed.length) process.exit(1);

if (!only) {
	const e = await run(["c++", ...TARGET, "-O2", "-w", "-mexec-model=reactor", ...objects, "-o", out, "-Wl,--gc-sections", "-Wl,--import-memory", "-Wl,--shared-memory", "-Wl,--initial-memory=33554432", "-Wl,--max-memory=2147483648", "-Wl,-z,stack-size=1048576", "-Wl,--strip-all",
		"-lwasi-emulated-signal", "-lwasi-emulated-getpid", "-lwasi-emulated-process-clocks", "-lwasi-emulated-mman"]);
	if (e) {
		console.error([...new Set(e.split("\n").filter((l) => /undefined symbol|error:/.test(l)))].join("\n") || e.slice(0, 4000));
		process.exit(1);
	}
	console.error(`${out}: ${(statSync(out).size / 1e6).toFixed(1)} MB`);
}
