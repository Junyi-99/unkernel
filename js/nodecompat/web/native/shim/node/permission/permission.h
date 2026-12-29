// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Instead of Node's permission.h: it is asked in JavaScript (../../permission.ts).
#ifndef SRC_PERMISSION_PERMISSION_H_
#define SRC_PERMISSION_PERMISSION_H_
#include <string_view>
#define PERMISSIONS(V)
namespace node { class Environment; namespace permission {
enum class PermissionScope { kFileSystem, kFileSystemRead, kFileSystemWrite, kOpenSSLStore };
class Permission { public: bool enabled() const { return false; } bool is_granted(Environment*, PermissionScope, std::string_view = "") const { return true; } bool warning_only() const { return false; } };
} }
#define THROW_IF_INSUFFICIENT_PERMISSIONS(...)
#define ERR_ACCESS_DENIED_IF_INSUFFICIENT_PERMISSIONS(...)
#define ASYNC_THROW_IF_INSUFFICIENT_PERMISSIONS(...)
#endif
