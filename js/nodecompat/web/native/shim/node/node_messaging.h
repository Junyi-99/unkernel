// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Instead of Node's node_messaging.h: messages are JavaScript's; an object that
// can be sent says what it is made of (TransferData), as in Node.
#ifndef SRC_NODE_MESSAGING_H_
#define SRC_NODE_MESSAGING_H_
#include "base_object-inl.h"
#include "env-inl.h"
namespace node::worker {
class TransferData : public MemoryRetainer {
 public:
	virtual BaseObjectPtr<BaseObject> Deserialize(Environment*, v8::Local<v8::Context>, std::unique_ptr<TransferData> self) = 0;
	virtual v8::Maybe<bool> FinalizeTransferWrite(v8::Local<v8::Context>, v8::ValueSerializer*) { return v8::Just(true); }
};
class Message {};
}
#endif
