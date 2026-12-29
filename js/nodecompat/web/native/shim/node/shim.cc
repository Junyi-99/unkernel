// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// What the sources here take from the rest of Node: callbacks into
// JavaScript, Buffer, errors, and the binding of streams' requests; and the
// functions glue.ts calls. Those of Node that this shortens are named.

#include <chrono>
#include <cstdarg>
#include <unordered_map>

#include "async_context_frame.h"
#include "async_wrap-inl.h"
#include "crypto/crypto_util.h"
#include "ncrypto.h"
#include "env-inl.h"
#include "node_buffer.h"
#include "node_errors.h"
#include "node_internals.h"
#include "stream_base-inl.h"
#include "util-inl.h"

KW_IMPORT(set_default_trigger) double kw_set_default_trigger(double id);
KW_IMPORT(realm_value) v8::H kw_realm_value(const char* name, int len);
KW_IMPORT(node_symbol) v8::H kw_node_symbol(const char* name, int len, bool is_private);
KW_IMPORT(emit_warning) void kw_emit_warning(const char* text, int len, const char* type, const char* code);
KW_IMPORT(timer_start) int kw_timer_start(uv_timer_t* handle, double after, double repeat);
KW_IMPORT(timer_stop) void kw_timer_stop(int timer);
KW_IMPORT(aborted) void kw_aborted(const char* text, int len);

namespace kw {
// -- Memory lent to C++ until the outermost call returns.
static std::vector<void*> lent;
static int depth = 0;
void* Borrow(size_t size) {
	void* p = malloc(size ? size : 1);
	lent.push_back(p);
	return p;
}
size_t Mark() { return lent.size(); }
namespace { struct Kept { std::vector<void*> blocks; std::unique_ptr<v8::BackingStore> store; }; }
std::unique_ptr<v8::BackingStore> Take(size_t mark, std::unique_ptr<v8::BackingStore> store) {
	auto* kept = new Kept{{lent.begin() + mark, lent.end()}, std::move(store)};
	lent.resize(mark);
	return v8::ArrayBuffer::NewBackingStore(nullptr, 0, [](void*, size_t, void* k) {
		for (void* p : static_cast<Kept*>(k)->blocks) free(p);
		delete static_cast<Kept*>(k);
	}, kept);
}
struct Entered {
	uint32_t top = scope_open();
	Entered() { depth++; }
	~Entered() {
		scope_close(top);
		if (--depth) return;
		std::vector<void*> all;
		all.swap(lent);
		for (void* p : all) free(p);
	}
};

// -- Buffers of the program's that native code reads into.
struct Pinned { v8::Global<v8::Value> view; size_t size; };
static std::unordered_map<char*, Pinned> pinned;
char* Pin(v8::Local<v8::Value> view) {
	size_t n = buffer_length(view.id());
	char* p = static_cast<char*>(malloc(n ? n : 1));
	pinned[p] = {v8::Global<v8::Value>(nullptr, view), n};
	return p;
}
void PinnedRead(char* p, size_t n) { buffer_write(pinned[p].view.id(), 0, p, n); }
void Unpin(char* p) { if (pinned.erase(p)) free(p); }
}  // namespace kw

#define KW_EXPORT(name) extern "C" __attribute__((export_name(#name)))
KW_EXPORT(kw_malloc) void* kw_malloc(size_t n) { return malloc(n); }
KW_EXPORT(kw_free) void kw_free(void* p) { free(p); }
KW_EXPORT(kw_call) void kw_call(v8::FunctionCallback f, v8::CallInfo* info) {
	// The result is a handle of the scope around this call, which glue.ts opened.
	kw::depth++;
	f(v8::FunctionCallbackInfo<v8::Value>(info));
	if (--kw::depth) return;
	std::vector<void*> all;
	all.swap(kw::lent);
	for (void* p : all) free(p);
}
KW_EXPORT(kw_weak) void kw_weak(v8::WeakCallbackInfo<void>::Callback f, void* parameter) {
	kw::Entered in;
	f(v8::WeakCallbackInfo<void>(parameter));
}
KW_EXPORT(kw_work) void kw_work(std::function<void()>* f) {
	{ kw::Entered in; (*f)(); }
	delete f;
}
KW_EXPORT(kw_timer) void kw_timer(uv_timer_t* h) {
	kw::Entered in;
	h->cb(h);
}
KW_EXPORT(kw_release) void kw_release(std::shared_ptr<v8::BackingStore>* store) { delete store; }

namespace node {
using v8::Context;
using v8::EscapableHandleScope;
using v8::Function;
using v8::FunctionCallbackInfo;
using v8::FunctionTemplate;
using v8::Global;
using v8::HandleScope;
using v8::Isolate;
using v8::Local;
using v8::Maybe;
using v8::MaybeLocal;
using v8::Object;
using v8::String;
using v8::Value;

namespace per_process {
Mutex env_var_mutex, cli_options_mutex;
uint64_t node_start_time = 0;
std::shared_ptr<PerProcessOptions> cli_options = std::make_shared<PerProcessOptions>();
EnabledDebugList enabled_debug_list;
bool v8_initialized = true;
}  // namespace per_process
KW_EXPORT(kw_option) void kw_option(int which, bool on) {
	auto& o = *per_process::cli_options;
	auto& env = *Environment::Get()->options();
	switch (which) {
		case 0: o.ssl_openssl_cert_store = on; break;
		case 1: o.openssl_legacy_provider = on; break;
		case 2: env.use_system_ca = o.per_isolate->per_env->use_system_ca = on; break;
		case 3: env.insecure_http_parser = on; break;
	}
}

// -- env.cc
Environment* Environment::Get() { static Environment* env = new Environment(); return env; }
IsolateData* IsolateData::Get() { static IsolateData* data = new IsolateData(); return data; }
Realm* Realm::GetCurrent(Isolate*) { static Realm* realm = new Realm(); return realm; }
Realm* Realm::GetCurrent(Local<Context>) { return GetCurrent(static_cast<Isolate*>(nullptr)); }
// JavaScript is running whenever this module is: a callback is never the first thing.
Environment::Environment() : stream_base_state_(isolate(), StreamBase::kNumStreamBaseStateFields), depth_(1) {
	provider_digest_cache = std::make_unique<ncrypto::DigestCache>();
	provider_cipher_cache = std::make_unique<ncrypto::CipherCache>();
#if OPENSSL_WITH_EVP_MAC
	provider_mac_cache = std::make_unique<ncrypto::MacCache>();
#endif
}
Environment::~Environment() = default;
Local<v8::Symbol> IsolateData::Symbol(const char* name) { return Local<v8::Symbol>::Of(kw_node_symbol(name, strlen(name), false)); }
Local<v8::Private> IsolateData::Private(const char* name) { return Local<v8::Private>::Of(kw_node_symbol(name, strlen(name), true)); }
/** A value that lib/'s bootstrap gives C++ in Node is asked of glue.ts. */
#define V(name, Type) \
	Local<Type> Realm::name() const { \
		if (name##_.IsEmpty()) { v8::H v = kw_realm_value(#name, sizeof(#name) - 1); if (v) const_cast<Realm*>(this)->name##_.Reset(isolate(), Local<Type>::Of(v)); } \
		return name##_.Get(isolate()); } \
	void Realm::set_##name(Local<Type> v) { name##_.Reset(isolate(), v); }
PER_REALM_STRONG_PERSISTENT_VALUES(V)
#undef V
Local<Value> Environment::GetNow() { return v8::Number::New(isolate(), static_cast<double>(uv_hrtime() / 1000000)); }

#define V(P) #P,
static const char* const providers[] = {NODE_ASYNC_PROVIDER_TYPES(V)};
#undef V
Local<String> AsyncHooks::provider_string(int i) { return OneByteString(Isolate::GetCurrent(), providers[i]); }
AsyncHooks::DefaultTriggerAsyncIdScope::DefaultTriggerAsyncIdScope(Environment*, double id) : old_(kw_set_default_trigger(id)) {}
AsyncHooks::DefaultTriggerAsyncIdScope::DefaultTriggerAsyncIdScope(AsyncWrap* w) : DefaultTriggerAsyncIdScope(w->env(), w->get_async_id()) {}
AsyncHooks::DefaultTriggerAsyncIdScope::~DefaultTriggerAsyncIdScope() { kw_set_default_trigger(old_); }

// -- api/callback.cc. What was queued with nextTick() is run by JavaScript, which is what calls this module.
InternalCallbackScope::InternalCallbackScope(AsyncWrap* w, int flags) : InternalCallbackScope(w->env(), w->object(), {w->get_async_id(), w->get_trigger_async_id()}, flags, w->context_frame()) {}
InternalCallbackScope::InternalCallbackScope(Environment* env, std::variant<Local<Object>, Local<Object>*> object, const async_context& c, int flags, Local<Value> frame)
	: env_(env), context_(c), object_(std::holds_alternative<Local<Object>>(object) ? std::get<0>(object) : *std::get<1>(object)), skip_hooks_(flags & kSkipAsyncHooks) {
	env->PushAsyncCallbackScope();
	HandleScope scope(env->isolate());
	frame_.Reset(env->isolate(), async_context_frame::exchange(env->isolate(), frame));
	env->async_hooks()->push_async_context(c.async_id, c.trigger_async_id, &object_);
	pushed_ = true;
	if (c.async_id != 0 && !skip_hooks_) AsyncWrap::EmitBefore(env, c.async_id);
}
void InternalCallbackScope::Close() {
	if (closed_) return;
	closed_ = true;
	if (!failed_ && context_.async_id != 0 && !skip_hooks_) AsyncWrap::EmitAfter(env_, context_.async_id);
	if (!pushed_) return;
	HandleScope scope(env_->isolate());
	env_->async_hooks()->pop_async_context(context_.async_id);
	async_context_frame::exchange(env_->isolate(), frame_.Get(env_->isolate()));
}
CallbackScope::CallbackScope(Isolate* i, Local<Object> o, async_context c) : CallbackScope(Environment::GetCurrent(i), o, c) {}
CallbackScope::CallbackScope(Environment* env, Local<Object> o, async_context c) : private_(new InternalCallbackScope(env, o, c)), try_catch_(env->isolate()) {}
CallbackScope::~CallbackScope() {
	if (try_catch_.HasCaught()) private_->MarkAsFailed(), kw::uncaught(try_catch_.Exception().id());
	delete private_;
}
MaybeLocal<Value> InternalMakeCallback(Environment* env, Local<Object> resource, Local<Object> recv, Local<Function> callback, int argc, Local<Value>* argv, async_context c, Local<Value> frame) {
	auto fields = env->async_hooks()->fields();
	bool trampoline = fields[AsyncHooks::kBefore] + fields[AsyncHooks::kAfter] + fields[AsyncHooks::kUsesExecutionAsyncResource] > 0 && env->async_hooks_callback_trampoline()->IsFunction();
	InternalCallbackScope scope(env, resource, c, trampoline ? InternalCallbackScope::kSkipAsyncHooks : InternalCallbackScope::kNoFlags, frame);
	MaybeLocal<Value> ret;
	if (trampoline) {
		std::vector<Local<Value>> args{v8::Number::New(env->isolate(), c.async_id), resource, callback};
		args.insert(args.end(), argv, argv + argc);
		ret = env->async_hooks_callback_trampoline()->Call(env->context(), recv, args.size(), args.data());
	} else {
		ret = callback->Call(env->context(), recv, argc, argv);
	}
	if (ret.IsEmpty()) scope.MarkAsFailed();
	return ret;
}
MaybeLocal<Value> MakeCallback(Isolate* i, Local<Object> recv, Local<Function> f, int argc, Local<Value>* argv, async_context c) { return InternalMakeCallback(Environment::Get(), recv, recv, f, argc, argv, c, v8::Undefined(i)); }
MaybeLocal<Value> MakeCallback(Isolate* i, Local<Object> recv, Local<String> name, int argc, Local<Value>* argv, async_context c) {
	Local<Value> f;
	if (!recv->Get(i->GetCurrentContext(), name).ToLocal(&f)) return {};
	if (!f->IsFunction()) return v8::Undefined(i);
	return MakeCallback(i, recv, f.As<Function>(), argc, argv, c);
}
MaybeLocal<Value> MakeCallback(Isolate* i, Local<Object> recv, const char* name, int argc, Local<Value>* argv, async_context c) { return MakeCallback(i, recv, OneByteString(i, name), argc, argv, c); }
MaybeLocal<Value> MakeSyncCallback(Isolate* i, Local<Object> recv, Local<Function> f, int argc, Local<Value>* argv) { return f->Call(i->GetCurrentContext(), recv, argc, argv); }

// -- node_buffer.cc
namespace Buffer {
bool HasInstance(Local<Value> v) { return v->IsArrayBufferView(); }
bool HasInstance(Local<Object> v) { return v->IsArrayBufferView(); }
char* Data(Local<Value> v) { return static_cast<char*>(v.As<v8::ArrayBufferView>()->Contents()); }
char* Data(Local<Object> v) { return Data(v.As<Value>()); }
size_t Length(Local<Value> v) { return kw::buffer_length(v.id()); }
size_t Length(Local<Object> v) { return kw::buffer_length(v.id()); }
MaybeLocal<v8::Uint8Array> New(Isolate*, Local<v8::ArrayBuffer> ab, size_t offset, size_t n) { return MaybeLocal<v8::Uint8Array>::Of(kw::view_new(ab.id(), offset, n, kw::kNodeBuffer)); }
MaybeLocal<v8::Uint8Array> New(Environment* env, Local<v8::ArrayBuffer> ab, size_t offset, size_t n) { return New(env->isolate(), ab, offset, n); }
MaybeLocal<Object> Copy(Isolate* i, const char* data, size_t n) { return New(i, Local<v8::ArrayBuffer>::Of(kw::buffer_copy_out(data, n)), 0, n); }
MaybeLocal<Object> Copy(Environment* env, const char* data, size_t n) { return Copy(env->isolate(), data, n); }
MaybeLocal<Object> New(Isolate* i, size_t n) { return New(i, v8::ArrayBuffer::New(i, n), 0, n); }
MaybeLocal<Object> New(Environment* env, size_t n) { return New(env->isolate(), n); }
MaybeLocal<Object> New(Isolate* i, char* data, size_t n, FreeCallback done, void* hint) {
	auto b = Copy(i, data, n);
	done(data, hint);
	return b;
}
MaybeLocal<Object> New(Environment* env, char* data, size_t n, FreeCallback done, void* hint) { return New(env->isolate(), data, n, done, hint); }
MaybeLocal<Object> New(Environment* env, char* data, size_t n) { return New(env->isolate(), data, n, [](char* p, void*) { free(p); }, nullptr); }
}  // namespace Buffer

// -- tcp_wrap.cc, path.cc
MaybeLocal<Object> AddressToJS(Environment* env, const sockaddr* addr, Local<Object> info) {
	if (info.IsEmpty()) info = Object::New(env->isolate());
	const bool six = addr->sa_family == AF_INET6;
	char ip[INET6_ADDRSTRLEN + UV_IF_NAMESIZE];
	uv_inet_ntop(addr->sa_family, six ? static_cast<const void*>(&reinterpret_cast<const sockaddr_in6*>(addr)->sin6_addr) : &reinterpret_cast<const sockaddr_in*>(addr)->sin_addr, ip, sizeof(ip));
	Local<Context> context = env->context();
	info->Set(context, env->address_string(), OneByteString(env->isolate(), ip)).Check();
	info->Set(context, env->family_string(), six ? env->ipv6_string() : env->ipv4_string()).Check();
	info->Set(context, env->port_string(), v8::Integer::New(env->isolate(), ntohs(six ? reinterpret_cast<const sockaddr_in6*>(addr)->sin6_port : reinterpret_cast<const sockaddr_in*>(addr)->sin_port))).Check();
	return info;
}
void ToNamespacedPath(Environment*, BufferValue*) {}

// -- node_errors.cc, node_process_events.cc, debug_utils.cc
namespace errors {
TryCatchScope::~TryCatchScope() {
	if (HasCaught() && mode_ != CatchMode::kNormal) kw::uncaught(Exception().id());
}
void TriggerUncaughtException(Isolate*, const v8::TryCatch& t) { kw::uncaught(t.Exception().id()); }
void TriggerUncaughtException(Isolate*, Local<Value> error, Local<v8::Message>, bool) { kw::uncaught(error.id()); }
}  // namespace errors
[[noreturn]] static void Aborted(const char* where, const char* what) {
	std::string s = std::string(where ? where : "") + ": " + (what ? what : "aborted");
	kw_aborted(s.data(), s.size());
	__builtin_trap();
}
void Assert(const AssertionInfo& i) { Aborted(i.file_line, (std::string(i.function) + ": Assertion `" + i.message + "' failed.").c_str()); }
void FWrite(FILE* f, const std::string& s) { fwrite(s.data(), s.size(), 1, f); }
void OnFatalError(const char* where, const char* what) { Aborted(where, what); }
AbortHandler GetAbortHandler() { return [](const char* where, const char* what) { Aborted(where, what); }; }
Maybe<bool> ProcessEmitWarningGeneric(Environment*, const char* text, const char* type, const char* code) {
	kw_emit_warning(text, strlen(text), type, code);
	return v8::Just(true);
}
Maybe<bool> ProcessEmitDeprecationWarning(Environment* env, const std::string& text, const char* code) { return ProcessEmitWarningGeneric(env, text.c_str(), "DeprecationWarning", code); }
MaybeLocal<Object> GetPerContextExports(Local<Context>, IsolateData*) { return Local<Object>::Of(kw_node_value(0)); }
namespace credentials { bool SafeGetenv(const char*, std::string*, Environment*) { return false; } }

// -- stream_wrap.cc: its requests and state, without the streams of libuv.
static void InitializeStreams(Local<Object> target, Local<Value>, Local<Context> context, void*) {
	Environment* env = Environment::GetCurrent(context);
	Isolate* isolate = env->isolate();
	auto constructed = [](const FunctionCallbackInfo<Value>& args) { CHECK(args.IsConstructCall()); };
	auto request = [&](const char* name, std::initializer_list<const char*> fields) {
		Local<FunctionTemplate> t = FunctionTemplate::New(isolate, constructed);
		t->InstanceTemplate()->SetInternalFieldCount(StreamReq::kInternalFieldCount);
		for (const char* f : fields) t->InstanceTemplate()->Set(OneByteString(isolate, f), v8::Null(isolate));
		t->Inherit(AsyncWrap::GetConstructorTemplate(env));
		SetConstructorFunction(context, target, name, t);
		return t->InstanceTemplate();
	};
	env->set_shutdown_wrap_template(request("ShutdownWrap", {"oncomplete", "callback", "handle"}));
	env->set_write_wrap_template(request("WriteWrap", {"oncomplete", "callback", "handle", "async", "bytes", "buffer"}));
	env->write_wrap_template()->Set(env->write_status_string(), v8::Null(isolate));
	struct Fields : StreamBase { using StreamBase::kReadBytesOrError, StreamBase::kArrayBufferOffset, StreamBase::kBytesWritten, StreamBase::kLastWriteWasAsync, StreamBase::kLastWriteErr; };
	constexpr int kReadBytesOrError = Fields::kReadBytesOrError, kArrayBufferOffset = Fields::kArrayBufferOffset, kBytesWritten = Fields::kBytesWritten, kLastWriteWasAsync = Fields::kLastWriteWasAsync, kLastWriteErr = Fields::kLastWriteErr;
	NODE_DEFINE_CONSTANT(target, kReadBytesOrError);
	NODE_DEFINE_CONSTANT(target, kArrayBufferOffset);
	NODE_DEFINE_CONSTANT(target, kBytesWritten);
	NODE_DEFINE_CONSTANT(target, kLastWriteWasAsync);
	NODE_DEFINE_CONSTANT(target, kLastWriteErr);
	target->Set(context, OneByteString(isolate, "streamBaseState"), env->stream_base_state().GetJSArray()).Check();
}
}  // namespace node
NODE_BINDING_CONTEXT_AWARE_INTERNAL(stream_wrap, node::InitializeStreams)

// -- libuv, and the sockets OpenSSL is not given (guest-libc.h)
extern "C" {
int __cxa_thread_atexit(void (*)(void*), void*, void*) { return 0; }
int kw_none(int, ...) { errno = ENOTSUP; return -1; }
void uv_close(uv_handle_t* h, uv_close_cb cb) {
	uv_timer_stop(h);
	node::Environment::Later([=] { cb(h); }, true);
}
int uv_timer_start(uv_timer_t* h, uv_timer_cb cb, uint64_t after, uint64_t repeat) {
	uv_timer_stop(h);
	h->cb = cb;
	h->timer = kw_timer_start(h, after, repeat);
	return 0;
}
int uv_timer_stop(uv_timer_t* h) {
	if (h->timer) kw_timer_stop(h->timer);
	h->timer = 0;
	return 0;
}
uint64_t uv_hrtime(void) { return std::chrono::steady_clock::now().time_since_epoch() / std::chrono::nanoseconds(1); }
uv_pid_t uv_os_getpid(void) { return 1; }
int uv_translate_sys_error(int e) { return e <= 0 ? e : -e; }
#define XX(name, value, text) case value: return #name;
const char* uv_err_name(int e) { switch (e) { UV_ERRNO_MAP(XX) } return "UNKNOWN"; }
#undef XX
#define XX(name, value, text) case value: return text;
const char* uv_strerror(int e) { switch (e) { UV_ERRNO_MAP(XX) } return "Unknown system error"; }
#undef XX
char* uv_err_name_r(int e, char* b, size_t n) { snprintf(b, n, "%s", uv_err_name(e)); return b; }
char* uv_strerror_r(int e, char* b, size_t n) { snprintf(b, n, "%s", uv_strerror(e)); return b; }
}
