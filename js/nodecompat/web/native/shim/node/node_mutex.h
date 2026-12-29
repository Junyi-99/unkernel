// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Instead of Node's node_mutex.h: one thread runs this.
#ifndef SRC_NODE_MUTEX_H_
#define SRC_NODE_MUTEX_H_
#include <memory>
#include <utility>
namespace node {
template <class T> class LibuvMutexTraits;
class Mutex { public: void Lock() {} void Unlock() {} void RdLock() {} void RdUnlock() {}
	class ScopedLock { public: explicit ScopedLock(const Mutex&) {} ~ScopedLock() {} };
	class ScopedReadLock { public: explicit ScopedReadLock(const Mutex&) {} ~ScopedReadLock() {} };
	class ScopedWriteLock { public: explicit ScopedWriteLock(const Mutex&) {} ~ScopedWriteLock() {} };
	class ScopedUnlock { public: explicit ScopedUnlock(const ScopedLock&) {} ~ScopedUnlock() {} }; };
using RwLock = Mutex;
class ConditionVariable { public: void Broadcast(const Mutex::ScopedLock&) {} void Signal(const Mutex::ScopedLock&) {} void Wait(const Mutex::ScopedLock&) {} };
template <class T> class ExclusiveAccess { public: template <class... A> explicit ExclusiveAccess(A&&... a) : item_(std::forward<A>(a)...) {}
	class Scoped { public: explicit Scoped(ExclusiveAccess* a) : p_(&a->item_) {} explicit Scoped(const std::shared_ptr<ExclusiveAccess>& a) : p_(&a->item_) {} T& operator*() const { return *p_; } T* operator->() const { return p_; } private: T* p_; };
 private: T item_; };
}  // namespace node
#endif
