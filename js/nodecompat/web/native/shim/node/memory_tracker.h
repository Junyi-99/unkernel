// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Instead of Node's memory_tracker.h: no heap snapshot shows these objects.
#ifndef SRC_MEMORY_TRACKER_H_
#define SRC_MEMORY_TRACKER_H_
#include <cstddef>
#include "uv.h"
#include "v8.h"
namespace node {
#define SET_MEMORY_INFO_NAME(Klass) inline const char* MemoryInfoName() const override { return #Klass; }
#define SET_SELF_SIZE(Klass) inline size_t SelfSize() const override { return sizeof(Klass); }
#define SET_NO_MEMORY_INFO() inline void MemoryInfo(node::MemoryTracker* tracker) const override {}
template <class T, class = void> struct MemoryRetainerTraits {};
class MemoryTracker {
 public:
	static const char* const kWeakEdge;
	template <class... A> void TrackField(A&&...) {} template <class... A> void TrackFieldWithSize(A&&...) {} template <class... A> void TrackInlineField(A&&...) {} template <class... A> void TrackInlineFieldWithSize(A&&...) {}
	template <class... A> void TraitTrack(A&&...) {} template <class... A> void TraitTrackInline(A&&...) {} template <class... A> void Track(A&&...) {} template <class... A> void TrackInline(A&&...) {}
};
class MemoryRetainer {
 public:
	virtual ~MemoryRetainer() = default;
	virtual void MemoryInfo(MemoryTracker*) const = 0;
	virtual const char* MemoryInfoName() const = 0;
	virtual size_t SelfSize() const = 0;
	virtual v8::Local<v8::Object> WrappedObject() const { return {}; }
	virtual bool IsRootNode() const { return false; }
	virtual v8::EmbedderGraph::Node::Detachedness GetDetachedness() const { return v8::EmbedderGraph::Node::Detachedness::kUnknown; }
};
}  // namespace node
#endif
