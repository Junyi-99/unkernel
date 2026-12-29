// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Instead of Node's node_external_reference.h: there is no snapshot.
#ifndef SRC_NODE_EXTERNAL_REFERENCE_H_
#define SRC_NODE_EXTERNAL_REFERENCE_H_
#include "v8.h"
namespace node { class ExternalReferenceRegistry { public: void Register(v8::FunctionCallback) {} void Register(const v8::CFunction&) {} }; }
#define NODE_BINDING_EXTERNAL_REFERENCE(modname, func)
#endif
