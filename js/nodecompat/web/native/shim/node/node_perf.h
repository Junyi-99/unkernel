// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Instead of Node's node_perf.h: the entries that perf_hooks' observers get, given to glue.ts.
#ifndef SRC_NODE_PERF_H_
#define SRC_NODE_PERF_H_
#include <string>
#include "env-inl.h"
#include "node_internals.h"
KW_IMPORT(perf_observed) bool kw_perf_observed(int type);
KW_IMPORT(perf_entry) void kw_perf_entry(v8::H name, int type, double start, double duration, v8::H detail);
namespace node::performance {
#define PERFORMANCE_NOW() uv_hrtime()
enum PerformanceEntryType { NODE_PERFORMANCE_ENTRY_TYPE_GC, NODE_PERFORMANCE_ENTRY_TYPE_HTTP, NODE_PERFORMANCE_ENTRY_TYPE_HTTP2, NODE_PERFORMANCE_ENTRY_TYPE_NET, NODE_PERFORMANCE_ENTRY_TYPE_DNS, NODE_PERFORMANCE_ENTRY_TYPE_QUIC };
template <class Traits> struct PerformanceEntry {
	using Details = typename Traits::Details;
	std::string name; double start_time, duration; Details details;
	PerformanceEntry(const std::string& n, double s, double d, const Details& details) : name(n), start_time(s), duration(d), details(details) {}
	void Notify(Environment* env) {
		v8::HandleScope scope(env->isolate());
		v8::Local<v8::Object> detail;
		if (kw_perf_observed(Traits::kType) && Traits::GetDetails(env, *this).ToLocal(&detail)) kw_perf_entry(OneByteString(env->isolate(), name).id(), Traits::kType, start_time, duration, detail.id());
	}
};
}  // namespace node::performance
#endif
