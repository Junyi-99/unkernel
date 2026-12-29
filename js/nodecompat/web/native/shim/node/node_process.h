// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Instead of Node's node_process.h: process is JavaScript's.
#ifndef SRC_NODE_PROCESS_H_
#define SRC_NODE_PROCESS_H_
#include "env.h"
namespace node {
v8::Maybe<bool> ProcessEmitWarningGeneric(Environment*, const char* warning, const char* type = nullptr, const char* code = nullptr);
template <class... A> v8::Maybe<bool> ProcessEmitWarning(Environment* env, const char* format, A&&... a) { return ProcessEmitWarningGeneric(env, SPrintF(format, std::forward<A>(a)...).c_str()); }
v8::Maybe<bool> ProcessEmitDeprecationWarning(Environment*, const std::string& warning, const char* code);
}
#endif
