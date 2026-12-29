// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Instead of Node's node.h: the part of it the sources here use.
#ifndef SRC_NODE_H_
#define SRC_NODE_H_
#include <cassert>
#include <climits>
#include <cstdint>
#include <memory>
#include <string>
#include <variant>
#include <vector>
#include <sys/types.h>
#include "node_version.h"
#include "v8.h"
#define NODE_EXTERN
#define NODE_EXTERN_PRIVATE
#define NODE_DEPRECATED(message, declarator) declarator
#ifndef NODE_STRINGIFY
#define NODE_STRINGIFY(n) NODE_STRINGIFY_HELPER(n)
#define NODE_STRINGIFY_HELPER(n) #n
#endif
struct uv_loop_s;
struct ssl_ctx_st;
namespace node {
class Environment;
class IsolateData;
class Realm;
class AsyncWrap;
class InternalCallbackScope;
struct SnapshotData;
class MultiIsolatePlatform;
using AbortHandler = void (*)(const char* location, const char* message);
struct ThreadId { uint64_t id = 0; };
v8::Local<v8::Value> ErrnoException(v8::Isolate*, int errorno, const char* syscall = nullptr, const char* message = nullptr, const char* path = nullptr);
v8::Local<v8::Value> UVException(v8::Isolate*, int errorno, const char* syscall = nullptr, const char* message = nullptr, const char* path = nullptr, const char* dest = nullptr);
typedef double async_id;
struct async_context { node::async_id async_id; node::async_id trigger_async_id; };
v8::MaybeLocal<v8::Value> MakeCallback(v8::Isolate*, v8::Local<v8::Object> recv, v8::Local<v8::Function> callback, int argc, v8::Local<v8::Value>* argv, async_context);
v8::MaybeLocal<v8::Value> MakeCallback(v8::Isolate*, v8::Local<v8::Object> recv, v8::Local<v8::String> symbol, int argc, v8::Local<v8::Value>* argv, async_context);
v8::MaybeLocal<v8::Value> MakeCallback(v8::Isolate*, v8::Local<v8::Object> recv, const char* method, int argc, v8::Local<v8::Value>* argv, async_context);
#define NODE_DEFINE_CONSTANT_(target, name, constant, attributes) \
	(target)->DefineOwnProperty((target)->GetIsolate()->GetCurrentContext(), v8::String::NewFromUtf8Literal((target)->GetIsolate(), name), \
		v8::Number::New((target)->GetIsolate(), static_cast<double>(constant)), static_cast<v8::PropertyAttribute>(attributes)).Check()
#define NODE_DEFINE_CONSTANT(target, constant) NODE_DEFINE_CONSTANT_(target, #constant, constant, v8::ReadOnly | v8::DontDelete)
#define NODE_DEFINE_HIDDEN_CONSTANT(target, constant) NODE_DEFINE_CONSTANT_(target, #constant, constant, v8::ReadOnly | v8::DontDelete | v8::DontEnum)
enum encoding { ASCII, UTF8, BASE64, UCS2, BINARY, HEX, BUFFER, BASE64URL, LATIN1 = BINARY };
encoding ParseEncoding(v8::Isolate*, v8::Local<v8::Value> encoding_v, encoding default_encoding = LATIN1);
typedef void (*addon_context_register_func)(v8::Local<v8::Object> exports, v8::Local<v8::Value> module, v8::Local<v8::Context> context, void* priv);
class CallbackScope {
 public:
	CallbackScope(v8::Isolate*, v8::Local<v8::Object> resource, async_context);
	CallbackScope(Environment*, v8::Local<v8::Object> resource, async_context);
	~CallbackScope();
 private:
	InternalCallbackScope* private_;
	v8::TryCatch try_catch_;
};
}  // namespace node
#endif  // SRC_NODE_H_
