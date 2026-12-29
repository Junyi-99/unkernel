// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Instead of Node's env.h: its Environment, IsolateData and Realm, with what
// the sources here ask of them. There is one of each. What the rest of Node
// knows of asynchronous work (async_hooks) is in JavaScript (glue.ts).
#ifndef SRC_ENV_H_
#define SRC_ENV_H_

#include <array>
#include <functional>
#include <map>
#include <memory>
#include <string>
#include <unordered_map>
#include <unordered_set>
#include <vector>

#include "aliased_buffer.h"
#include "base_object_types.h"
#include "debug_utils.h"
#include "env_properties.h"
#include "handle_wrap.h"
#include "node.h"
#include "node_binding.h"
#include "node_options.h"
#include "permission/permission.h"
#include "util.h"
#include "uv.h"
#include "v8.h"

KW_IMPORT(hook_field) uint32_t kw_hook_field(int i);
KW_IMPORT(hook_id) double kw_hook_id(int i);
KW_IMPORT(hook_function) v8::H kw_hook_function(int i);
KW_IMPORT(hook_new_id) double kw_hook_new_id();
KW_IMPORT(hook_push) void kw_hook_push(double id, double trigger, v8::H resource);
KW_IMPORT(hook_pop) bool kw_hook_pop(double id);
KW_IMPORT(hook_frame) v8::H kw_hook_frame(v8::H set);
KW_IMPORT(later) void kw_later(void* work, bool ref);
KW_IMPORT(node_value) v8::H kw_node_value(int which);

namespace ncrypto {
class CipherCache;
class DigestCache;
class MacCache;
}
namespace node {
class Environment;
class Realm;
class BaseObject;
using PrincipalRealm = Realm;

namespace performance { class PerformanceState; }

class AsyncHooks {
 public:
	enum Fields { kInit, kBefore, kAfter, kDestroy, kPromiseResolve, kTotals, kCheck, kStackLength, kUsesExecutionAsyncResource, kFieldsCount };
	enum UidFields { kExecutionAsyncId, kTriggerAsyncId, kAsyncIdCounter, kDefaultTriggerAsyncId, kUidFieldsCount };
	struct FieldsView { uint32_t operator[](int i) const { return kw_hook_field(i); } v8::Local<v8::Array> GetJSArray() { return {}; } };
	FieldsView fields() const { return {}; }
	v8::Local<v8::String> provider_string(int i);
	void push_async_context(double id, double trigger, v8::Local<v8::Object>* r) { kw_hook_push(id, trigger, r ? r->id() : 0); }
	bool pop_async_context(double id) { return kw_hook_pop(id); }
	void clear_async_id_stack() {}
	struct ArrayView { v8::Local<v8::Array> GetJSArray() { return {}; } };
	ArrayView async_id_fields() { return {}; }
	ArrayView async_ids_stack() { return {}; }
	v8::Local<v8::Array> js_execution_async_resources() { return {}; }
	v8::Local<v8::Object> native_execution_async_resource(size_t) { return {}; }
	v8::Local<v8::Array> GetPromiseHooks(v8::Isolate*) { return {}; }

	class DefaultTriggerAsyncIdScope {
	 public:
		explicit DefaultTriggerAsyncIdScope(Environment* env, double id);
		explicit DefaultTriggerAsyncIdScope(AsyncWrap* wrap);
		~DefaultTriggerAsyncIdScope();
		DefaultTriggerAsyncIdScope(const DefaultTriggerAsyncIdScope&) = delete;
	 private:
		double old_;
	};
};

class IsolateData {
 public:
	std::unordered_map<const char*, v8::Eternal<v8::String>> static_str_map;
	static IsolateData* Get();
	v8::Isolate* isolate() const { return v8::Isolate::GetCurrent(); }
	uv_loop_t* event_loop() const { return nullptr; }
	uint16_t* embedder_id_for_non_cppgc() const { static uint16_t id; return &id; }
	uint16_t* embedder_id_for_cppgc() const { static uint16_t id; return &id; }
	std::shared_ptr<PerIsolateOptions> options() { static auto o = std::make_shared<PerIsolateOptions>(); return o; }
#define V(name, text) v8::Local<v8::Private> name() { if (name##_.IsEmpty()) name##_.Set(isolate(), Private(#name)); return name##_.Get(isolate()); }
	PER_ISOLATE_PRIVATE_SYMBOL_PROPERTIES(V)
#undef V
#define V(name, text) v8::Local<v8::Symbol> name() { if (name##_.IsEmpty()) name##_.Set(isolate(), Symbol(text)); return name##_.Get(isolate()); }
	PER_ISOLATE_SYMBOL_PROPERTIES(V)
#undef V
#define V(name, text) v8::Local<v8::String> name() { if (name##_.IsEmpty()) name##_.Set(isolate(), v8::String::NewFromUtf8Literal(isolate(), text)); return name##_.Get(isolate()); }
	PER_ISOLATE_STRING_PROPERTIES(V)
#undef V
#define V(name, Type) v8::Local<Type> name() { return name##_.Get(isolate()); } void set_##name(v8::Local<Type> v) { name##_.Reset(isolate(), v); }
	PER_ISOLATE_TEMPLATE_PROPERTIES(V)
#undef V
 private:
	/** The one lib/ has by that name in internalBinding('symbols'). */
	static v8::Local<v8::Symbol> Symbol(const char* name);
	static v8::Local<v8::Private> Private(const char* name);
#define V(name, text) v8::Eternal<v8::Private> name##_;
	PER_ISOLATE_PRIVATE_SYMBOL_PROPERTIES(V)
#undef V
#define V(name, text) v8::Eternal<v8::Symbol> name##_;
	PER_ISOLATE_SYMBOL_PROPERTIES(V)
#undef V
#define V(name, text) v8::Eternal<v8::String> name##_;
	PER_ISOLATE_STRING_PROPERTIES(V)
#undef V
#define V(name, Type) v8::Global<Type> name##_;
	PER_ISOLATE_TEMPLATE_PROPERTIES(V)
#undef V
};

class Realm {
 public:
	enum Kind { kPrincipal, kShadowRealm };
	Environment* env() const;
	v8::Isolate* isolate() const { return v8::Isolate::GetCurrent(); }
	IsolateData* isolate_data() const { return IsolateData::Get(); }
	v8::Local<v8::Context> context() const { return isolate()->GetCurrentContext(); }
	Kind kind() const { return kPrincipal; }
	static Realm* GetCurrent(v8::Isolate*);
	static Realm* GetCurrent(v8::Local<v8::Context>);
	template <class T> static Realm* GetCurrent(const v8::FunctionCallbackInfo<T>&) { return GetCurrent(v8::Isolate::GetCurrent()); }
	void TrackBaseObject(BaseObject* o) { objects_.insert(o); }
	void UntrackBaseObject(BaseObject* o) { objects_.erase(o); }
	int64_t base_object_count() const { return objects_.size(); }
	template <class T, class... A> T* AddBindingData(v8::Local<v8::Object> target, A&&... a) {
		T* t = new T(this, target, std::forward<A>(a)...);
		t->ClearWeak();
		data_[static_cast<int>(T::binding_type_int)] = t;
		return t;
	}
	template <class T> static T* GetBindingData(v8::Local<v8::Context> c) { return static_cast<T*>(GetCurrent(c)->data_[static_cast<int>(T::binding_type_int)]); }
	template <class T, class U> static T* GetBindingData(const v8::FunctionCallbackInfo<U>&) { return GetBindingData<T>(v8::Isolate::GetCurrent()->GetCurrentContext()); }
	template <class T> static T* GetBindingData() { return GetBindingData<T>(v8::Isolate::GetCurrent()->GetCurrentContext()); }
	template <class T> static T* GetBindingData(Environment*) { return GetBindingData<T>(); }
	v8::MaybeLocal<v8::Value> ExecuteBootstrapper(const char*) { return {}; }
#define V(name, Type) v8::Local<Type> name() const; void set_##name(v8::Local<Type> v);
	PER_REALM_STRONG_PERSISTENT_VALUES(V)
#undef V
 private:
	std::unordered_set<BaseObject*> objects_;
	std::map<int, void*> data_;
#define V(name, Type) v8::Global<Type> name##_;
	PER_REALM_STRONG_PERSISTENT_VALUES(V)
#undef V
};

class Cleanable { public: virtual ~Cleanable() = default; };
using CleanupCallback = void (*)(void*);
namespace CallbackFlags { enum Flags { kUnrefed = 0, kRefed = 1 }; }

/** Where a stream that lib/ reads without a buffer of its own puts what came: Node cuts many out of one ArrayBuffer, here each gets one. */
class StreamReadSlab {
 public:
	uv_buf_t Allocate(v8::Isolate*, size_t n) { char* p = static_cast<char*>(malloc(n)); given_.insert(p); return uv_buf_init(p, n); }
	bool Commit(v8::Isolate* i, const uv_buf_t& b, size_t n, v8::Local<v8::ArrayBuffer>* ab, size_t* offset) {
		if (!given_.erase(b.base)) return false;
		*ab = v8::Local<v8::ArrayBuffer>::Of(kw::buffer_copy_out(b.base, n));
		*offset = 0;
		free(b.base);
		return true;
	}
	bool Release(const uv_buf_t& b) { if (!given_.erase(b.base)) return false; free(b.base); return true; }
 private:
	std::unordered_set<char*> given_;
};

class Environment {
 public:
	static Environment* Get();
	static Environment* GetCurrent(v8::Isolate*) { return Get(); }
	static Environment* GetCurrent(v8::Local<v8::Context>) { return Get(); }
	template <class T> static Environment* GetCurrent(const v8::FunctionCallbackInfo<T>&) { return Get(); }
	v8::Isolate* isolate() const { return v8::Isolate::GetCurrent(); }
	v8::Local<v8::Context> context() const { return isolate()->GetCurrentContext(); }
	IsolateData* isolate_data() const { return IsolateData::Get(); }
	Realm* principal_realm() const { return Realm::GetCurrent(isolate()); }
	v8::ExternalMemoryAccounter* external_memory_accounter() const { static v8::ExternalMemoryAccounter a; return &a; }
	uv_loop_t* event_loop() const { return nullptr; }
	AsyncHooks* async_hooks() { return &hooks_; }
	double new_async_id() { return kw_hook_new_id(); }
	double execution_async_id() { return kw_hook_id(AsyncHooks::kExecutionAsyncId); }
	double trigger_async_id() { return kw_hook_id(AsyncHooks::kTriggerAsyncId); }
	double get_default_trigger_async_id() { double d = kw_hook_id(AsyncHooks::kDefaultTriggerAsyncId); return d < 0 ? execution_async_id() : d; }
	std::vector<double>* destroy_async_id_list() { return &destroyed_; }
	AliasedInt32Array& stream_base_state() { return stream_base_state_; }
	size_t async_callback_scope_depth() const { return depth_; }
	void PushAsyncCallbackScope() { depth_++; }
	void PopAsyncCallbackScope() { depth_--; }
	bool can_call_into_js() const { return !stopping_; }
	bool has_run_bootstrapping_code() const { return true; }
	typedef ListHead<HandleWrap, &HandleWrap::handle_wrap_queue_> HandleWrapQueue;
	HandleWrapQueue* handle_wrap_queue() { return &handle_wrap_queue_; }
	bool is_stopping() const { return stopping_; }
	bool is_main_thread() const { return true; }
	bool owns_process_state() const { return true; }
	uint64_t thread_id() const { return 0; }
	uint64_t time_origin() const { return 0; }
	performance::PerformanceState* performance_state() { return nullptr; }
	permission::Permission* permission() { static permission::Permission p; return &p; }
	std::shared_ptr<EnvironmentOptions> options() { static auto o = std::make_shared<EnvironmentOptions>(); return o; }
	std::shared_ptr<KVStore> env_vars() { return nullptr; }
	EnabledDebugList* enabled_debug_list() { return &debug_; }
	void PrintSyncTrace() const {}
	void RunWeakRefCleanup() {}
	void ResetPromiseHooks(v8::Local<v8::Function>, v8::Local<v8::Function>, v8::Local<v8::Function>, v8::Local<v8::Function>) {}
	v8::Local<v8::Value> GetNow();
	bool EmitProcessEnvWarning() { return false; }
	bool EmitErrNameWarning() { return false; }
	void ThrowError(const char* m) { isolate()->ThrowException(v8::Exception::Error(v8::String::NewFromUtf8(isolate(), m).ToLocalChecked())); }
	void ThrowTypeError(const char* m) { isolate()->ThrowException(v8::Exception::TypeError(v8::String::NewFromUtf8(isolate(), m).ToLocalChecked())); }
	void ThrowRangeError(const char* m) { isolate()->ThrowException(v8::Exception::RangeError(v8::String::NewFromUtf8(isolate(), m).ToLocalChecked())); }
	void ThrowErrnoException(int e, const char* call = nullptr, const char* m = nullptr, const char* path = nullptr) { isolate()->ThrowException(ErrnoException(isolate(), e, call, m, path)); }
	void ThrowUVException(int e, const char* call = nullptr, const char* m = nullptr, const char* path = nullptr, const char* dest = nullptr) { isolate()->ThrowException(UVException(isolate(), e, call, m, path, dest)); }
	/** Not run at the end of the program: the worker ends with it. */
	void AddCleanupHook(CleanupCallback, void*) {}
	void RemoveCleanupHook(CleanupCallback, void*) {}
	template <class F> void SetImmediate(F&& cb, CallbackFlags::Flags flags = CallbackFlags::kRefed) { Later([this, cb = std::make_shared<std::decay_t<F>>(std::forward<F>(cb))]() { (*cb)(this); }, flags == CallbackFlags::kRefed); }
	template <class F> void SetImmediateThreadsafe(F&& cb, CallbackFlags::Flags flags = CallbackFlags::kRefed) { SetImmediate(std::forward<F>(cb), flags); }
	template <class F> void RequestInterrupt(F&& cb) { SetImmediate(std::forward<F>(cb)); }
	static void Later(std::function<void()> f, bool ref) { kw_later(new std::function<void()>(std::move(f)), ref); }
	uv_buf_t allocate_managed_buffer(size_t n) { return uv_buf_init(static_cast<char*>(malloc(n)), n); }
	std::unique_ptr<v8::BackingStore> release_managed_buffer(const uv_buf_t& b) { return b.base ? v8::ArrayBuffer::NewBackingStore(b.base, b.len, [](void* p, size_t, void*) { free(p); }, nullptr) : nullptr; }
	void recycle_managed_buffer(std::unique_ptr<v8::BackingStore>) {}
	StreamReadSlab& stream_read_slab() { return slab_; }

#define V(name, text) v8::Local<v8::Private> name() const { return isolate_data()->name(); }
	PER_ISOLATE_PRIVATE_SYMBOL_PROPERTIES(V)
#undef V
#define V(name, text) v8::Local<v8::Symbol> name() const { return isolate_data()->name(); }
	PER_ISOLATE_SYMBOL_PROPERTIES(V)
#undef V
#define V(name, text) v8::Local<v8::String> name() const { return isolate_data()->name(); }
	PER_ISOLATE_STRING_PROPERTIES(V)
#undef V
#define V(name, Type) v8::Local<Type> name() const { return isolate_data()->name(); } void set_##name(v8::Local<Type> v) { isolate_data()->set_##name(v); }
	PER_ISOLATE_TEMPLATE_PROPERTIES(V)
#undef V
#define V(name, Type) v8::Local<Type> name() const { return principal_realm()->name(); } void set_##name(v8::Local<Type> v) { principal_realm()->set_##name(v); }
	PER_REALM_STRONG_PERSISTENT_VALUES(V)
#undef V

	uint64_t hash_cache_generation = 0;
	std::unique_ptr<ncrypto::DigestCache> provider_digest_cache;
	std::unique_ptr<ncrypto::CipherCache> provider_cipher_cache;
	std::vector<std::string> supported_hash_algorithms;
	uint64_t mac_cache_generation = 0;
	std::unique_ptr<ncrypto::MacCache> provider_mac_cache;
	std::vector<std::string> supported_mac_algorithms;
	bool supported_mac_algorithms_initialized = false;

	Environment();
	~Environment();
 private:
	AsyncHooks hooks_;
	StreamReadSlab slab_;
	HandleWrapQueue handle_wrap_queue_;
	std::vector<double> destroyed_;
	AliasedInt32Array stream_base_state_;
	EnabledDebugList debug_;
	size_t depth_ = 0;
	bool stopping_ = false;
};
inline Environment* Realm::env() const { return Environment::Get(); }
}  // namespace node
#endif  // SRC_ENV_H_
