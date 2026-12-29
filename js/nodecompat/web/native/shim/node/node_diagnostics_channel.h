// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Instead of Node's node_diagnostics_channel.h: no channel is published to by native code.
#ifndef SRC_NODE_DIAGNOSTICS_CHANNEL_H_
#define SRC_NODE_DIAGNOSTICS_CHANNEL_H_
#include "base_object-inl.h"
#include "env-inl.h"
namespace node::diagnostics_channel {
struct Channel : BaseObject {
	static BaseObjectPtr<Channel> Get(Environment*, std::string_view) { return {}; }
	bool HasSubscribers() const { return false; }
	void Publish(Environment*, v8::Local<v8::Value>) {}
};
struct BindingData {
	static constexpr int binding_type_int = -1;
	uint32_t GetOrCreateChannelIndex(const std::string&) { return 0; }
	void SetChannelStatusCallback(uint32_t, std::function<void(bool)>) {}
};
}
#endif
