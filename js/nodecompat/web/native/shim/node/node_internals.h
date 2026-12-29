// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Instead of Node's node_internals.h.
#ifndef SRC_NODE_INTERNALS_H_
#define SRC_NODE_INTERNALS_H_
#include <string>
#include <variant>
#include "env.h"
#include "node.h"
#include "node_binding.h"
#include "node_mutex.h"
#include "tracing/trace_event.h"
#include "util.h"
#include "uv.h"
#include "v8.h"
struct sockaddr;
namespace node {
namespace per_process { extern Mutex env_var_mutex; extern uint64_t node_start_time; }
v8::MaybeLocal<v8::Object> AddressToJS(Environment*, const sockaddr*, v8::Local<v8::Object> info = v8::Local<v8::Object>());
void PrintStackTrace(v8::Isolate*, v8::Local<v8::StackTrace>);
void PrintCaughtException(v8::Isolate*, v8::Local<v8::Context>, const v8::TryCatch&);
namespace Buffer {
v8::MaybeLocal<v8::Object> Copy(Environment*, const char* data, size_t len);
v8::MaybeLocal<v8::Object> New(Environment*, size_t size);
v8::MaybeLocal<v8::Object> New(Environment*, char* data, size_t length, void (*callback)(char*, void*), void* hint);
v8::MaybeLocal<v8::Object> New(Environment*, char* data, size_t length);
v8::MaybeLocal<v8::Uint8Array> New(Environment*, v8::Local<v8::ArrayBuffer>, size_t byte_offset, size_t length);
template <class T> v8::MaybeLocal<v8::Object> New(Environment* env, MaybeStackBuffer<T>* b) {
	return b->IsInvalidated() ? v8::MaybeLocal<v8::Object>() : Copy(env, reinterpret_cast<char*>(b->out()), b->length() * sizeof(T));
}
}  // namespace Buffer
v8::MaybeLocal<v8::Value> InternalMakeCallback(Environment*, v8::Local<v8::Object> resource, v8::Local<v8::Object> recv, v8::Local<v8::Function>, int argc, v8::Local<v8::Value>* argv, async_context, v8::Local<v8::Value> frame);
v8::MaybeLocal<v8::Value> MakeSyncCallback(v8::Isolate*, v8::Local<v8::Object> recv, v8::Local<v8::Function>, int argc, v8::Local<v8::Value>* argv);
class InternalCallbackScope {
 public:
	enum Flags { kNoFlags = 0, kSkipAsyncHooks = 1, kSkipTaskQueues = 2 };
	InternalCallbackScope(Environment*, std::variant<v8::Local<v8::Object>, v8::Local<v8::Object>*>, const async_context&, int flags = kNoFlags, v8::Local<v8::Value> frame = v8::Local<v8::Value>());
	explicit InternalCallbackScope(AsyncWrap*, int flags = 0);
	~InternalCallbackScope() { Close(); env_->PopAsyncCallbackScope(); }
	void Close();
	bool Failed() const { return failed_; }
	void MarkAsFailed() { failed_ = true; }
 private:
	Environment* env_;
	async_context context_;
	v8::Local<v8::Object> object_;
	v8::Global<v8::Value> frame_;
	bool failed_ = false, pushed_ = false, closed_ = false, skip_hooks_;
};
class DebugSealHandleScope { public: explicit DebugSealHandleScope(v8::Isolate* = nullptr) {} ~DebugSealHandleScope() {} };
/** Work for a thread of libuv's pool in Node; here a later turn of the event loop. */
class ThreadPoolWork {
 public:
	ThreadPoolWork(Environment* env, const char*) : env_(env) {}
	virtual ~ThreadPoolWork() = default;
	void ScheduleWork() { Environment::Later([this]() { DoThreadPoolWork(); AfterThreadPoolWork(0); }, true); }
	int CancelWork() { return UV_EBUSY; }
	virtual void DoThreadPoolWork() = 0;
	virtual void AfterThreadPoolWork(int status) = 0;
	Environment* env() const { return env_; }
 private:
	Environment* env_;
};
namespace credentials { bool SafeGetenv(const char* key, std::string* text, Environment* env = nullptr); }
bool HasSignalJSHandler(int);
double GetCurrentTimeInMicroseconds();
v8::MaybeLocal<v8::Object> GetPerContextExports(v8::Local<v8::Context>, IsolateData* = nullptr);
encoding ParseEncoding(v8::Isolate*, v8::Local<v8::Value> encoding_v, v8::Local<v8::Value> encoding_id, encoding default_encoding);
}  // namespace node
#endif
