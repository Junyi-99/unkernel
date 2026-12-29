// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Instead of Node's node_options.h: the options the sources here read, set by glue.ts.
#ifndef SRC_NODE_OPTIONS_H_
#define SRC_NODE_OPTIONS_H_
#include <memory>
#include <string>
#include "node_mutex.h"
namespace node {
struct EnvironmentOptions { bool use_system_ca = false; uint64_t max_http_header_size = 16 * 1024; bool insecure_http_parser = false; bool verify_base_objects = false; bool pending_deprecation = false; };
struct PerIsolateOptions { std::shared_ptr<EnvironmentOptions> per_env = std::make_shared<EnvironmentOptions>(); };
struct PerProcessOptions {
	bool ssl_openssl_cert_store = false, enable_fips_crypto = false, force_fips_crypto = false, enable_fips_indicator_events = false, openssl_legacy_provider = false, openssl_shared_config = false;
	std::string force_fips_crypto_policy = "provider", openssl_config; int64_t secure_heap = 0, secure_heap_min = 2;
	std::shared_ptr<PerIsolateOptions> per_isolate = std::make_shared<PerIsolateOptions>();
};
namespace per_process { extern Mutex cli_options_mutex; extern std::shared_ptr<PerProcessOptions> cli_options; }
}  // namespace node
#endif
