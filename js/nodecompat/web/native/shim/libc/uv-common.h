/* SPDX-License-Identifier: MIT */
/* For libuv's inet.c, of which nothing else is here. */
#include <netinet/in.h>
#include <stdio.h>
static inline void uv__strscpy(char* d, const char* s, size_t n) { snprintf(d, n, "%s", s); }
#define ARRAY_SIZE(a) (sizeof(a) / sizeof((a)[0]))
