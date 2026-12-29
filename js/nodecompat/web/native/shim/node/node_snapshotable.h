// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Instead of Node's node_snapshotable.h: there is no snapshot; the objects that could be in one are as others.
#ifndef SRC_NODE_SNAPSHOTABLE_H_
#define SRC_NODE_SNAPSHOTABLE_H_
#include "base_object-inl.h"
#include "env-inl.h"
namespace node {
struct InternalFieldInfoBase { template <class T> static T* New(EmbedderObjectType) { return new T(); } };
class SnapshotableObject : public BaseObject {
 public:
	SnapshotableObject(Realm* realm, v8::Local<v8::Object> wrap, EmbedderObjectType type) : BaseObject(realm, wrap), type_(type) {}
	virtual bool PrepareForSerialization(v8::Local<v8::Context>, v8::SnapshotCreator*) = 0;
	virtual InternalFieldInfoBase* Serialize(int index) = 0;
	EmbedderObjectType type() { return type_; }
 private:
	EmbedderObjectType type_;
};
#define DCHECK_IS_SNAPSHOT_SLOT(index)
#define SERIALIZABLE_OBJECT_METHODS() \
	bool PrepareForSerialization(v8::Local<v8::Context>, v8::SnapshotCreator*) override; \
	InternalFieldInfoBase* Serialize(int index) override; \
	static void Deserialize(v8::Local<v8::Context>, v8::Local<v8::Object> holder, int index, InternalFieldInfoBase*);
}  // namespace node
#endif
