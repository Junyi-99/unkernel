// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Instead of Node's tracing/trace_event.h: no events of native code.
#ifndef SRC_TRACING_TRACE_EVENT_H_
#define SRC_TRACING_TRACE_EVENT_H_
#include <cstdint>
#define TRACING_CATEGORY_NODE "node"
#define TRACING_CATEGORY_NODE1(one) TRACING_CATEGORY_NODE "," TRACING_CATEGORY_NODE "." #one
#define TRACING_CATEGORY_NODE2(one, two) TRACING_CATEGORY_NODE "," TRACING_CATEGORY_NODE "." #one "," TRACING_CATEGORY_NODE "." #one "." #two
inline const uint8_t* kw_no_trace() { static uint8_t no = 0; return &no; }
#define TRACE_EVENT_API_GET_CATEGORY_GROUP_ENABLED(...) kw_no_trace()
#define TRACE_EVENT_NESTABLE_ASYNC_BEGIN0(...) ((void)0)
#define TRACE_EVENT_NESTABLE_ASYNC_BEGIN1(...) ((void)0)
#define TRACE_EVENT_NESTABLE_ASYNC_END0(...) ((void)0)
#define TRACE_EVENT_NESTABLE_ASYNC_END1(...) ((void)0)
#define TRACE_EVENT_BEGIN0(...) ((void)0)
#define TRACE_EVENT_END0(...) ((void)0)
#define TRACE_COUNTER1(...) ((void)0)
namespace node::tracing { struct AsyncWrapArgs { AsyncWrapArgs(int64_t, int64_t) {} }; }
#endif
