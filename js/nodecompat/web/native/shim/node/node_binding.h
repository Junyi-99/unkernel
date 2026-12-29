// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Instead of Node's node_binding.h: a binding is a pair of functions of this
// module that glue.ts calls to fill internalBinding(name)'s object.
#ifndef SRC_NODE_BINDING_H_
#define SRC_NODE_BINDING_H_
#include "node.h"
#include "v8.h"
#define NODE_BINDING_CONTEXT_AWARE_INTERNAL(modname, regfunc) \
	extern "C" __attribute__((export_name("context_" #modname))) void kw_context_##modname(v8::H target) { \
		regfunc(v8::Local<v8::Object>::Of(target), v8::Undefined(v8::Isolate::GetCurrent()), v8::Isolate::GetCurrent()->GetCurrentContext(), nullptr); }
#define NODE_BINDING_PER_ISOLATE_INIT(modname, func) \
	extern "C" __attribute__((export_name("isolate_" #modname))) void kw_isolate_##modname(v8::H target) { func(node::IsolateData::Get(), v8::Local<v8::ObjectTemplate>::Of(target)); }
#endif  // SRC_NODE_BINDING_H_
