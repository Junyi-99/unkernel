/* SPDX-License-Identifier: MIT */
/* What OpenSSL's sources name of a system that has sockets and a dynamic
 * linker. None of it is there (none.c): the program's sockets are the guest's,
 * and OpenSSL is given bytes. */
#ifndef GUEST_LIBC_H_
#define GUEST_LIBC_H_
#include <netinet/in.h>
#include <sys/socket.h>
#ifndef SO_ERROR
#define SO_ERROR 4
#endif
#ifndef SO_KEEPALIVE
#define SO_KEEPALIVE 9
#endif
#ifndef SO_REUSEADDR
#define SO_REUSEADDR 2
#endif
#ifndef SO_BROADCAST
#define SO_BROADCAST 6
#endif
#ifndef SO_RCVTIMEO
#define SO_RCVTIMEO 20
#define SO_SNDTIMEO 21
#endif
#ifndef SOMAXCONN
#define SOMAXCONN 128
#endif
#ifndef __cplusplus
struct msghdr; struct sockaddr;
int kw_none(int, ...);
#define socket(...) kw_none(0)
#define socketpair(...) kw_none(0)
#define bind(...) kw_none(0)
#define listen(...) kw_none(0)
#define connect(...) kw_none(0)
#define accept(...) kw_none(0)
#define setsockopt(...) kw_none(0)
#define getsockopt(...) kw_none(0)
#define getsockname(...) kw_none(0)
#define getpeername(...) kw_none(0)
#define recvfrom(...) kw_none(0)
#define sendto(...) kw_none(0)
#define pthread_exit(x) __builtin_trap()
#define inet_ntoa(a) "0.0.0.0"
typedef struct { const char* dli_fname; } Dl_info;
#define dladdr(...) kw_none(0)
#endif
#endif
