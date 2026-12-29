// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Instead of Node's async_context_frame.h: the frame is JavaScript's (glue.ts).
#ifndef SRC_ASYNC_CONTEXT_FRAME_H_
#define SRC_ASYNC_CONTEXT_FRAME_H_
#include "env.h"
namespace node::async_context_frame {
inline v8::Local<v8::Value> current(v8::Isolate*) { return v8::Local<v8::Value>::Of(kw_hook_frame(0)); }
inline v8::Local<v8::Value> exchange(v8::Isolate*, v8::Local<v8::Value> v) { auto old = current(nullptr); kw_hook_frame(v.IsEmpty() ? v8::Undefined(nullptr).id() : v.id()); return old; }
}
#endif
