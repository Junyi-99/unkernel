// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Instead of libuv's header: its types and error numbers (the guest's, that
// is Linux's, whatever the module's libc has), and the few functions the
// sources here call. Streams and requests are only names: the handles are
// JavaScript's.
#ifndef UV_H
#define UV_H
#include <errno.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <sys/types.h>
#include <sys/socket.h>
#include <netinet/in.h>
#include <arpa/inet.h>
#ifndef PATH_MAX
#define PATH_MAX 4096
#endif
#define UV_ERRNO_MAP(XX) \
	XX(E2BIG, -7, "argument list too long") \
	XX(EACCES, -13, "permission denied") \
	XX(EADDRINUSE, -98, "address already in use") \
	XX(EADDRNOTAVAIL, -99, "address not available") \
	XX(EAFNOSUPPORT, -97, "address family not supported") \
	XX(EAGAIN, -11, "resource temporarily unavailable") \
	XX(EAI_ADDRFAMILY, -3000, "address family not supported") \
	XX(EAI_AGAIN, -3001, "temporary failure") \
	XX(EAI_BADFLAGS, -3002, "bad ai_flags value") \
	XX(EAI_BADHINTS, -3013, "invalid value for hints") \
	XX(EAI_CANCELED, -3003, "request canceled") \
	XX(EAI_FAIL, -3004, "permanent failure") \
	XX(EAI_FAMILY, -3005, "ai_family not supported") \
	XX(EAI_MEMORY, -3006, "out of memory") \
	XX(EAI_NODATA, -3007, "no address") \
	XX(EAI_NONAME, -3008, "unknown node or service") \
	XX(EAI_OVERFLOW, -3009, "argument buffer overflow") \
	XX(EAI_PROTOCOL, -3014, "resolved protocol is unknown") \
	XX(EAI_SERVICE, -3010, "service not available for socket type") \
	XX(EAI_SOCKTYPE, -3011, "socket type not supported") \
	XX(EALREADY, -114, "connection already in progress") \
	XX(EBADF, -9, "bad file descriptor") \
	XX(EBUSY, -16, "resource busy or locked") \
	XX(ECANCELED, -125, "operation canceled") \
	XX(ECHARSET, -4080, "invalid Unicode character") \
	XX(ECONNABORTED, -103, "software caused connection abort") \
	XX(ECONNREFUSED, -111, "connection refused") \
	XX(ECONNRESET, -104, "connection reset by peer") \
	XX(EDESTADDRREQ, -89, "destination address required") \
	XX(EEXIST, -17, "file already exists") \
	XX(EFAULT, -14, "bad address in system call argument") \
	XX(EFBIG, -27, "file too large") \
	XX(EHOSTUNREACH, -113, "host is unreachable") \
	XX(EINTR, -4, "interrupted system call") \
	XX(EINVAL, -22, "invalid argument") \
	XX(EIO, -5, "i/o error") \
	XX(EISCONN, -106, "socket is already connected") \
	XX(EISDIR, -21, "illegal operation on a directory") \
	XX(ELOOP, -40, "too many symbolic links encountered") \
	XX(EMFILE, -24, "too many open files") \
	XX(EMSGSIZE, -90, "message too long") \
	XX(ENAMETOOLONG, -36, "name too long") \
	XX(ENETDOWN, -100, "network is down") \
	XX(ENETUNREACH, -101, "network is unreachable") \
	XX(ENFILE, -23, "file table overflow") \
	XX(ENOBUFS, -105, "no buffer space available") \
	XX(ENODEV, -19, "no such device") \
	XX(ENOENT, -2, "no such file or directory") \
	XX(ENOMEM, -12, "not enough memory") \
	XX(ENONET, -64, "machine is not on the network") \
	XX(ENOPROTOOPT, -92, "protocol not available") \
	XX(ENOSPC, -28, "no space left on device") \
	XX(ENOSYS, -38, "function not implemented") \
	XX(ENOTCONN, -107, "socket is not connected") \
	XX(ENOTDIR, -20, "not a directory") \
	XX(ENOTEMPTY, -39, "directory not empty") \
	XX(ENOTSOCK, -88, "socket operation on non-socket") \
	XX(ENOTSUP, -95, "operation not supported on socket") \
	XX(EOVERFLOW, -75, "value too large for defined data type") \
	XX(EPERM, -1, "operation not permitted") \
	XX(EPIPE, -32, "broken pipe") \
	XX(EPROTO, -71, "protocol error") \
	XX(EPROTONOSUPPORT, -93, "protocol not supported") \
	XX(EPROTOTYPE, -91, "protocol wrong type for socket") \
	XX(ERANGE, -34, "result too large") \
	XX(EROFS, -30, "read-only file system") \
	XX(ESHUTDOWN, -108, "cannot send after transport endpoint shutdown") \
	XX(ESPIPE, -29, "invalid seek") \
	XX(ESRCH, -3, "no such process") \
	XX(ETIMEDOUT, -110, "connection timed out") \
	XX(ETXTBSY, -26, "text file is busy") \
	XX(EXDEV, -18, "cross-device link not permitted") \
	XX(UNKNOWN, -4094, "unknown error") \
	XX(EOF, -4095, "end of file") \
	XX(ENXIO, -6, "no such device or address") \
	XX(EMLINK, -31, "too many links") \
	XX(EHOSTDOWN, -112, "host is down") \
	XX(EREMOTEIO, -121, "remote I/O error") \
	XX(ENOTTY, -25, "inappropriate ioctl for device") \
	XX(EFTYPE, -4028, "inappropriate file type or format") \
	XX(EILSEQ, -84, "illegal byte sequence") \
	XX(ESOCKTNOSUPPORT, -94, "socket type not supported") \
	XX(ENODATA, -61, "no data available") \
	XX(EUNATCH, -49, "protocol driver not attached") \
	XX(ENOEXEC, -8, "exec format error")
#ifdef __cplusplus
extern "C" {
#endif
typedef enum {
#define XX(name, value, _) UV_##name = value,
	UV_ERRNO_MAP(XX)
#undef XX
	UV_ERRNO_MAX = -4096
} uv_errno_t;
typedef struct uv_buf_t { char* base; size_t len; } uv_buf_t;
typedef struct uv_loop_s uv_loop_t;
typedef int uv_file;
typedef int uv_os_fd_t;
typedef int uv_pid_t;
typedef enum { UV_UNKNOWN_HANDLE = 0, UV_TCP, UV_NAMED_PIPE, UV_TTY, UV_UDP, UV_FILE } uv_handle_type;
#define UV_IF_NAMESIZE 17
typedef struct uv_handle_s { void* data; uv_loop_t* loop; uv_handle_type type; int timer; void (*cb)(struct uv_handle_s*); } uv_handle_t;
typedef uv_handle_t uv_stream_t, uv_pipe_t, uv_tty_t, uv_timer_t, uv_async_t, uv_prepare_t, uv_check_t, uv_idle_t;
typedef struct uv_tcp_s { uv_handle_t handle; } uv_tcp_t;
typedef struct uv_udp_s { uv_handle_t handle; } uv_udp_t;
static inline int uv_tcp_getsockname(const uv_tcp_t* h, struct sockaddr* a, int* n) { return UV_ENOSYS; }
static inline int uv_tcp_getpeername(const uv_tcp_t* h, struct sockaddr* a, int* n) { return UV_ENOSYS; }
static inline int uv_udp_getsockname(const uv_udp_t* h, struct sockaddr* a, int* n) { return UV_ENOSYS; }
static inline int uv_udp_getpeername(const uv_udp_t* h, struct sockaddr* a, int* n) { return UV_ENOSYS; }
typedef void (*uv_close_cb)(uv_handle_t*);
typedef void (*uv_timer_cb)(uv_timer_t*);
/* Of handles there are only timers that no program waits for (perf_hooks' interval histogram). */
void uv_close(uv_handle_t* h, uv_close_cb cb);
int uv_timer_start(uv_timer_t* h, uv_timer_cb cb, uint64_t after, uint64_t repeat);
int uv_timer_stop(uv_timer_t* h);
static inline int uv_timer_init(uv_loop_t* l, uv_timer_t* h) { h->timer = 0; return 0; }
static inline void uv_ref(uv_handle_t* h) {}
static inline void uv_unref(uv_handle_t* h) {}
static inline int uv_has_ref(const uv_handle_t* h) { return 0; }
static inline int uv_is_active(const uv_handle_t* h) { return h->timer != 0; }
/* The loop's iterations are not seen: histograms of them stay empty. */
static inline int uv_prepare_init(uv_loop_t* l, uv_prepare_t* h) { h->timer = 0; return 0; }
static inline int uv_check_init(uv_loop_t* l, uv_check_t* h) { h->timer = 0; return 0; }
static inline int uv_prepare_start(uv_prepare_t* h, uv_timer_cb cb) { return 0; }
static inline int uv_check_start(uv_check_t* h, uv_timer_cb cb) { return 0; }
static inline int uv_prepare_stop(uv_prepare_t* h) { return 0; }
static inline int uv_check_stop(uv_check_t* h) { return 0; }
static inline int uv_backend_timeout(const uv_loop_t* l) { return 0; }
static inline uint64_t uv_now(const uv_loop_t* l) { return 0; }
typedef struct uv_req_s { void* data; } uv_req_t;
typedef uv_req_t uv_write_t, uv_shutdown_t, uv_connect_t, uv_work_t;
#define UV_FS_COPYFILE_EXCL 1
#define UV_FS_COPYFILE_FICLONE 2
#define UV_FS_COPYFILE_FICLONE_FORCE 4
typedef enum { UV_FS_ACCESS = 12, UV_FS_COPYFILE = 24 } uv_fs_type;
typedef struct uv_fs_s { void* data; ssize_t result; void* ptr; } uv_fs_t;
typedef struct { const char* name; int type; } uv_dirent_t;
typedef struct { uint64_t st_mode; } uv_stat_t;
/* No files: tlsbinding.ts reads them. */
static inline int uv_fs_scandir(uv_loop_t* l, uv_fs_t* r, const char* p, int f, void* cb) { return UV_ENOENT; }
static inline int uv_fs_scandir_next(uv_fs_t* r, uv_dirent_t* e) { return UV_EOF; }
static inline int uv_fs_stat(uv_loop_t* l, uv_fs_t* r, const char* p, void* cb) { return UV_ENOENT; }
static inline void uv_fs_req_cleanup(uv_fs_t* r) {}
typedef int uv_thread_t;
static inline int uv_thread_create(uv_thread_t* t, void (*f)(void*), void* arg) { return UV_ENOTSUP; }
static inline int uv_thread_join(uv_thread_t* t) { return 0; }
typedef int uv_once_t;
#define UV_ONCE_INIT 0
static inline void uv_once(uv_once_t* once, void (*f)(void)) { if (!*once) *once = 1, f(); }
typedef struct { int none; } uv_mutex_t, uv_rwlock_t, uv_cond_t;
static inline uv_buf_t uv_buf_init(char* base, unsigned int len) { uv_buf_t b; b.base = base; b.len = len; return b; }
uint64_t uv_hrtime(void);
const char* uv_err_name(int err);
const char* uv_strerror(int err);
char* uv_err_name_r(int err, char* buf, size_t len);
char* uv_strerror_r(int err, char* buf, size_t len);
int uv_translate_sys_error(int err);
int uv_inet_ntop(int af, const void* src, char* dst, size_t size);
int uv_inet_pton(int af, const char* src, void* dst);
int uv_ip4_addr(const char* ip, int port, struct sockaddr_in* addr);
int uv_ip6_addr(const char* ip, int port, struct sockaddr_in6* addr);
int uv_ip4_name(const struct sockaddr_in* src, char* dst, size_t size);
int uv_ip6_name(const struct sockaddr_in6* src, char* dst, size_t size);
int uv_if_indextoname(unsigned int i, char* buf, size_t* size);
uv_pid_t uv_os_getpid(void);
#ifdef __cplusplus
}
#endif
#endif
