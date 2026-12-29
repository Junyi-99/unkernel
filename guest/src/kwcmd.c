// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
/*
 * kwcmd: run a command the host provides (static aarch64 musl),
 * `kwbox cmd` in the base's kw layer (kwbox.c, which also runs kwcmd
 * under any name but its own). The reverse of kwtty: there the host runs
 * a guest program, here a guest process stands for a function of the host
 * (js/core/commands.ts: createKernel({ commands }), vm.addCommand()).
 *
 *   NAME [ARG...]            through a link /run/kw/bin/NAME -> /usr/bin/kwbox
 *                            (the directory is first on PATH: kw-path.sh,
 *                            kwtty.c): the host's command NAME
 *   kwbox cmd run NAME [ARG...]
 *                            the same without a link
 *   kwbox cmd sync [NAME...]
 *                            make /run/kw/bin hold a link for each NAME and
 *                            no other link to kwbox (the SDK runs this
 *                            through kwtty whenever its commands change)
 *
 * This process is the command as far as the guest can tell: its name, its
 * arguments, its stdin, stdout and stderr, its exit status. It connects to
 * the host (AF_VSOCK, CID 2, port 1020), sends its arguments, environment
 * and working directory, then writes what the host sends to stdout and
 * stderr, sends its stdin as the host asks for it, and exits with the
 * status the host gives, or dies by the signal it names. Signals are not
 * caught: one that kills it (Ctrl-C,
 * SIGTERM, SIGPIPE from a closed stdout) closes the connection, which is
 * how the host learns the command is gone.
 *
 * Frames, both directions, as kwtty's: u8 type, u8 flags (bit 0 critical:
 * a receiver that does not know the type fails; unknown other types are
 * skipped), u16 payload length, payload. Integers are little-endian.
 *
 *   guest -> host  10 ARG    one argument; the first is NAME
 *                  11 ENV    one KEY=VALUE (one longer than a frame is
 *                            left out)
 *                  13 ARG0   argv[0] as it was given, where that is not
 *                            NAME (a path, or the caller's own word)
 *                  1 START   after every ARG and ENV: u16 version (3), u16
 *                            ttys (bit 0 stdin, 1 stdout, 2 stderr is a
 *                            terminal; bits 3 to 5 what stdin is, 6 to 8
 *                            stdout, 9 to 11 stderr: 0 not told, 1 a file
 *                            or a device, 2 a pipe or UNIX socket, 3 a TCP
 *                            socket, 4 anything else), u16 rows, cols (of the first
 *                            terminal among stdout, stderr, stdin; else
 *                            0), u32 pid, uid, gid, then the working
 *                            directory
 *                  2 DATA    bytes from stdin (after STDIN)
 *                  7 EOF     stdin ended (or cannot be read)
 *   host -> guest  9 STDIN   read stdin once: answered by one DATA or by EOF
 *                            (stdin is read only for these, so a command
 *                            leaves alone what it does not ask for: a
 *                            terminal's typeahead, the rest of a pipe)
 *                  2 DATA    bytes for stdout
 *                  8 STDERR  bytes for stderr
 *                  4 EXIT    u8 how (0 exit, 1 signal), u8 status, then for
 *                            a signal its name without "SIG" ("TERM"): the
 *                            guest exits with the status, or resets that
 *                            signal's disposition and raises it (128 + its
 *                            number if that does not end it, 128 for a
 *                            name it does not know)
 *                  5 ERROR   a message for stderr; the guest exits 127
 *                            (the host has no such command)
 *                  12 EXEC   (version 2) become the guest's own NAME: the
 *                            next one on PATH that is no link to kwbox, with
 *                            the same arguments, environment and stdio. The
 *                            connection closes. None found: 127 (126 when
 *                            one is there but does not run)
 *
 * File system service (OPEN, CLOSE and READ from version 2, the rest from
 * version 3): the host may ask this process to run file system calls for
 * it, at any time after START.
 *
 *                  host -> guest  16 FSREQ   u32 id, u16 op, the op's arguments
 *                  guest -> host  17 FSRESP  u32 id, u8 last (0: more frames
 *                                            of this answer follow), bytes
 *
 * The bytes of one answer, all frames joined: i32 errno (0, or a Linux
 * errno), then the op's result. Ops and arguments (str: u32 length, bytes;
 * all integers little-endian) are listed at fs_request(). An older guest
 * skips both frames (neither is critical): the host sees version 1 in START.
 *
 * Process and socket service (version 3): the host
 * may start processes and open sockets in this guest, so that what the JS
 * program on the host runs and listens on is in the guest's namespaces
 * (js/nodecompat/svc.ts). Request/answer calls that fit in one
 * round trip are more FSREQ ops (27 SPAWNSYNC, 28 KILL, 29 LOOKUP, 30
 * SPAWN, listed at do_fs()). Everything with a lifetime is a channel, a u32 the host
 * picks (the guest picks it, with bit 31 set, for accepted connections):
 *
 *                  host -> guest  18 SVCREQ  u32 chan, u8 op, arguments
 *                  guest -> host  19 SVCEVT  u32 chan, u8 kind, arguments
 *
 * A channel is a process (3 streams: 0 its stdin, 1 stdout, 2 stderr; each
 * a UNIX socket pair, as Node's) or a socket (stream 0 both ways) or a
 * listening socket. Input is pulled: the guest reads a stream only as far
 * as the credit the host granted (READ), so a slow reader paces the
 * producer; output is acknowledged (WACK) once it was written, so the host
 * can bound what it has in flight. SVCREQ ops (str: u32 length, bytes):
 *   (SPAWN is FSREQ op 30, u32 channel then the arguments of op 27 below,
 *             so that its answer, the pid or an errno, is at once)
 *   2 CONNECT u8 kind (0 TCP, 1 UNIX), str host or path, u32 port: DNS here;
 *             the socket is a new one, or the channel's (FSREQ op 46)
 *   3 LISTEN  u8 kind, str host or path ("": any), u32 port, u32 backlog,
 *             then maybe u32 flags (BIND_*)
 *   4 WRITE   u8 stream, bytes
 *   5 WEOF    u8 stream: no more writes (stdin ends; a socket's FIN)
 *   6 READ    u8 stream, u32 n: grant n more bytes of credit
 *   8 FREE    close all of it (a process is not killed, but still reaped),
 *             a socket after what was written to it is out
 *   9 CLOSERD u8 stream: no more reading of the stream
 *   15 WRITEFD u32 channel, u8 stream, bytes: WRITE to an IPC channel (FSREQ
 *             ops 45, 48) with that channel's socket (SCM_RIGHTS). One waits at
 *             a time: another goes without its socket, as when a process has no
 *             room for one, and Node's IPC sends that message again
 *   16 RDSTOP u8 stream: take back the credit granted
 *   20 SETOPT an option of a socket, as sock_option() has it
 *   21 RESET  FREE, with an RST instead of a FIN
 * SVCEVT kinds: 3 DATA u8 stream,
 * bytes; 4 EOF u8 stream; 5 EXIT u8 how (0 exit, 1 signal), i32 status or
 * signal number (of a process started by op 30); 6 WACK u32 bytes written; 7 CONNECTED local, remote; 8
 * CONNERR i32 errno; 9 LISTENING local; 10 LISTENERR i32; 11 ACCEPTED u32
 * channel, local, remote; 12 STREAMERR u8 stream, i32 errno (then the
 * stream is over), u8 1 if it is writing that failed; 20 HANDLE u32 channel, u8 SO_TYPE, local, remote: a socket
 * that came with the next DATA. An address is u8 family (4, 6, 0 UNIX), u32 port, str.
 * Signals' numbers are Linux's.
 *
 * What the process itself has or is, for the program's `process` and `os`
 * (js/nodecompat/processbinding.ts), are FSREQ ops 60 to 68, listed at do_fs().
 * A caught signal is a channel (op 66): an SVCEVT DATA, u8 0, u8 the number,
 * for each one that came.
 *
 * Synchronous calls can come through memory both sides see instead (the
 * protocol: js/nodecompat/direct.ts): FSREQ op 70 AREA (16 bytes -> u32
 * id) exports it with /dev/kwshm, and bit 0x8000 of an FSREQ's op says that
 * the program is blocked on this call, so the next one may well come at once
 * and be there: this process then looks for it a little before it sleeps
 * (area_look()).
 *
 * Datagram sockets are channels too, for js/nodecompat/udpbinding.ts: FSREQ
 * ops 40 UDPBIND, 41 UDPFD, 42 UDPCTL (and 43 IFADDRS), listed at do_fs(),
 * then SVCREQ ops
 *   10 SEND   one datagram, or a part of it (see svc_dgsend())
 *   11 RECV   u32 n: grant n more bytes of credit; a datagram takes its
 *             bytes and 64
 *   8 FREE    close it; what was not sent yet is answered with ECANCELED
 * and SVCEVT kinds: 15 DGRAM u8 1, bytes: a part of one that does not fit a
 * frame; u8 0, address, bytes: the rest or all of it; 16 SENT i32 errno, one
 * for each datagram and in their order; 17 DGRAMERR i32 errno of receiving
 * (the socket goes on).
 *
 * Exit: the host's status; 127 with a message when the host does not
 * provide the command (no vsock device, nothing listening, ERROR); 126 when
 * the connection is lost before EXIT or an argument does not fit a frame;
 * 1 when stdout cannot be written (EPIPE with SIGPIPE ignored).
 */
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <dirent.h>
#include <netdb.h>
#include <ifaddrs.h>
#include <net/if.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <netpacket/packet.h>
#include <limits.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <stdarg.h>
#include <stdatomic.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/inotify.h>
#include <grp.h>
#include <sys/auxv.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/statfs.h>
#include <sys/sysmacros.h>
#include <sys/time.h>
#include <sys/signalfd.h>
#include <sys/uio.h>
#include <sys/utsname.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>
#include <linux/vm_sockets.h>
#include "kwconnect.h"

/* The host's port; js/core/commands.ts has it as CMD_PORT. */
#define KWCMD_PORT	1020
#define KWCMD_VERSION	3
#define KWCMD_PATH	"/usr/bin/kwbox"	/* the links' target: kwbox.c */
#define KWCMD_DIR	"/run/kw/bin"
#define NAME_MAX_LEN	64

#define T_START		1
#define T_DATA		2
#define T_EXIT		4
#define T_ERROR		5
#define T_EOF		7
#define T_STDERR	8
#define T_STDIN		9
#define T_ARG		10
#define T_ENV		11
#define T_EXEC		12
#define T_ARG0		13
#define T_FSREQ		16
#define T_FSRESP	17
#define T_SVCREQ	18
#define T_SVCEVT	19
#define F_CRITICAL	0x01

#define HDR		4
#define MAX_PAYLOAD	0xffff
#define IN_MAX		16384		/* stdin per DATA frame */

static const char *name = "kwcmd";

/* The terminal as it was, while the host's command has it in raw mode (TTY, FSREQ op 31). */
static struct termios tty_saved;
static volatile sig_atomic_t tty_is_raw;

static int want_stdin, in_eof;	/* a STDIN is not answered yet; stdin ended */

static void tty_restore(void)
{
	if (tty_is_raw)
		tcsetattr(0, TCSADRAIN, &tty_saved);
	tty_is_raw = 0;
}

static void __attribute__((noreturn, format(printf, 2, 3))) die(int code, const char *fmt, ...)
{
	va_list ap;

	fprintf(stderr, "%s: ", name);
	va_start(ap, fmt);
	vfprintf(stderr, fmt, ap);
	va_end(ap);
	fputc('\n', stderr);
	tty_restore();
	exit(code);
}

static void put16(unsigned char *p, unsigned int v)
{
	p[0] = v;
	p[1] = v >> 8;
}

static void put32(unsigned char *p, uint32_t v)
{
	put16(p, v);
	put16(p + 2, v >> 16);
}

/* A command's name: a file name that is no option and not kwcmd's or kwbox's own. */
static int valid_name(const char *n)
{
	size_t len = strlen(n);

	if (!len || len > NAME_MAX_LEN || n[0] == '.' || n[0] == '-' || !strcmp(n, "kwcmd") || !strcmp(n, "kwbox"))
		return 0;
	for (; *n; n++)
		if (!((*n >= 'a' && *n <= 'z') || (*n >= 'A' && *n <= 'Z') || (*n >= '0' && *n <= '9') || strchr("._+-", *n)))
			return 0;
	return 1;
}

static int is_link(const char *path)
{
	char t[sizeof(KWCMD_PATH) + 1];
	ssize_t n = readlink(path, t, sizeof(t));

	return n == (ssize_t)sizeof(KWCMD_PATH) - 1 && !memcmp(t, KWCMD_PATH, n);
}

/* sync: errors as "kwcmd: what: text (errno N)", which the SDK reads. */
static int do_sync(int n, char **names)
{
	char path[sizeof(KWCMD_DIR) + 1 + 256];
	struct dirent *e;
	DIR *d;

	for (int i = 0; i < n; i++) {
		if (!valid_name(names[i])) {
			errno = EINVAL;
			die(1, "%s: not a command name (errno %d)", names[i], errno);
		}
	}
	if ((mkdir("/run/kw", 0755) && errno != EEXIST) || (mkdir(KWCMD_DIR, 0755) && errno != EEXIST))
		die(1, "mkdir %s: %s (errno %d)", KWCMD_DIR, strerror(errno), errno);
	d = opendir(KWCMD_DIR);
	if (!d)
		die(1, "%s: %s (errno %d)", KWCMD_DIR, strerror(errno), errno);
	while ((e = readdir(d))) {
		int keep = 0;

		for (int i = 0; i < n && !keep; i++)
			keep = !strcmp(e->d_name, names[i]);
		snprintf(path, sizeof(path), "%s/%s", KWCMD_DIR, e->d_name);
		if (!keep && is_link(path))
			unlink(path);
	}
	closedir(d);
	for (int i = 0; i < n; i++) {
		snprintf(path, sizeof(path), "%s/%s", KWCMD_DIR, names[i]);
		if (is_link(path))
			continue;
		unlink(path);
		if (symlink(KWCMD_PATH, path))
			die(1, "link %s: %s (errno %d)", path, strerror(errno), errno);
	}
	return 0;
}

static int s = -1;
static unsigned char out[HDR + IN_MAX];		/* stdin being read for a DATA frame */
/* Frames for the host not sent yet (all of them go through here once the loop runs). */
static unsigned char *eq;
static size_t eqlen, eqcap, eqoff;
#define BACKLOG()	(eqlen - eqoff)
static unsigned char in[2 * (HDR + MAX_PAYLOAD)];	/* socket bytes not yet handled */
static size_t ilen;

static void __attribute__((noreturn)) lost(void)
{
	die(126, "lost the connection to the host");
}

/* Before the loop: the whole frame, waiting where the socket is full. */
static void send_frame(unsigned int type, const void *p, size_t len)
{
	unsigned char h[HDR] = { type, 0 };
	struct iovec iov[2] = { { h, HDR }, { (void *)p, len } };
	size_t off = 0;

	put16(h + 2, len);
	while (off < HDR + len) {
		struct msghdr m = { 0 };
		struct pollfd pf = { .fd = s, .events = POLLOUT };
		ssize_t n;

		if (off < HDR) {
			iov[0].iov_base = h + off;
			iov[0].iov_len = HDR - off;
			m.msg_iov = iov;
			m.msg_iovlen = 2;
		} else {
			iov[1].iov_base = (char *)p + (off - HDR);
			iov[1].iov_len = len - (off - HDR);
			m.msg_iov = iov + 1;
			m.msg_iovlen = 1;
		}
		n = sendmsg(s, &m, MSG_NOSIGNAL);
		if (n > 0) {
			off += n;
			continue;
		}
		if (errno != EAGAIN && errno != EINTR)
			lost();
		poll(&pf, 1, -1);
	}
}

static void flush_out(void)
{
	while (eqoff < eqlen) {
		ssize_t n = send(s, eq + eqoff, eqlen - eqoff, MSG_NOSIGNAL);

		if (n < 0) {
			if (errno == EAGAIN || errno == EINTR)
				return;
			/* The host closed: what it sent before (EXIT) is still to be read, so only drop what is queued. */
			eqlen = eqoff = 0;
			return;
		}
		eqoff += n;
	}
	eqlen = eqoff = 0;
}

/* A frame of the payload a||b, queued and sent as far as the socket takes it. */
static void eq_put(unsigned int type, const void *a, size_t an, const void *b, size_t bn)
{
	size_t need = HDR + an + bn;

	if (eqoff && eqoff == eqlen)
		eqlen = eqoff = 0;
	if (eqlen + need > eqcap) {
		size_t cap = eqcap ? eqcap : 65536;

		while (cap < eqlen + need)
			cap *= 2;
		eq = realloc(eq, cap);
		if (!eq)
			die(126, "out of memory");
		eqcap = cap;
	}
	eq[eqlen] = type;
	eq[eqlen + 1] = 0;
	put16(eq + eqlen + 2, an + bn);
	if (an)
		memcpy(eq + eqlen + HDR, a, an);
	if (bn)
		memcpy(eq + eqlen + HDR + an, b, bn);
	eqlen += need;
}

/* The payload is in out + HDR already. */
static void queue(unsigned int type, size_t len)
{
	eq_put(type, out + HDR, len, NULL, 0);
	flush_out();
}

/* Output for fd 1 or 2, all of it. A stdout that cannot be written ends the command; stderr's errors are ignored. */
static void write_all(int fd, const unsigned char *p, size_t len)
{
	while (len) {
		ssize_t n = write(fd, p, len);

		if (n >= 0) {
			p += n;
			len -= n;
		} else if (errno == EAGAIN) {
			struct pollfd pf = { .fd = fd, .events = POLLOUT };

			poll(&pf, 1, -1);
		} else if (errno != EINTR) {
			if (fd == 1)
				_exit(1);
			return;
		}
	}
}

static int resend_eof;

/* As kwtty's (js/core/tty.ts TTY_SIGNALS). */
static const struct { const char *name; int sig; } signals[] = {
	{ "HUP", SIGHUP }, { "INT", SIGINT }, { "QUIT", SIGQUIT }, { "ILL", SIGILL },
	{ "TRAP", SIGTRAP }, { "ABRT", SIGABRT }, { "BUS", SIGBUS }, { "FPE", SIGFPE },
	{ "KILL", SIGKILL }, { "USR1", SIGUSR1 }, { "SEGV", SIGSEGV }, { "USR2", SIGUSR2 },
	{ "PIPE", SIGPIPE }, { "ALRM", SIGALRM }, { "TERM", SIGTERM }, { "CHLD", SIGCHLD },
	{ "CONT", SIGCONT }, { "STOP", SIGSTOP }, { "TSTP", SIGTSTP }, { "TTIN", SIGTTIN },
	{ "TTOU", SIGTTOU }, { "URG", SIGURG }, { "XCPU", SIGXCPU }, { "XFSZ", SIGXFSZ },
	{ "VTALRM", SIGVTALRM }, { "PROF", SIGPROF }, { "WINCH", SIGWINCH }, { "IO", SIGIO },
	{ "PWR", SIGPWR }, { "SYS", SIGSYS },
};

/* EXIT by signal: die by it, as the shell's wait() should see it. */
static void __attribute__((noreturn)) die_by(const unsigned char *n, size_t len)
{
	tty_restore();
	for (size_t i = 0; i < sizeof(signals) / sizeof(signals[0]); i++) {
		if (strlen(signals[i].name) == len && !memcmp(signals[i].name, n, len)) {
			sigset_t set;

			signal(signals[i].sig, SIG_DFL);
			sigemptyset(&set);
			sigaddset(&set, signals[i].sig);
			sigprocmask(SIG_UNBLOCK, &set, NULL);
			raise(signals[i].sig);
			_exit(128 + signals[i].sig);
		}
	}
	_exit(128);
}


/* ---- File system service ---- */

static void drain_out(void)
{
	while (BACKLOG()) {
		struct pollfd pf = { .fd = s, .events = POLLOUT };

		flush_out();
		if (BACKLOG())
			poll(&pf, 1, -1);
	}
}

static void put64(unsigned char *p, uint64_t v)
{
	put32(p, v);
	put32(p + 4, v >> 32);
}

/* A growing answer: errno first, then the result. */
struct buf { unsigned char *p; size_t len, cap; };

static int bgrow(struct buf *b, size_t more)
{
	if (b->len + more > b->cap) {
		size_t cap = b->cap ? b->cap : 256;
		unsigned char *n;

		while (cap < b->len + more)
			cap *= 2;
		n = realloc(b->p, cap);
		if (!n)
			return -1;
		b->p = n;
		b->cap = cap;
	}
	return 0;
}

static int bput(struct buf *b, const void *d, size_t n)
{
	if (bgrow(b, n))
		return -1;
	memcpy(b->p + b->len, d, n);
	b->len += n;
	return 0;
}

static int bput32(struct buf *b, uint32_t v)
{
	unsigned char t[4];

	put32(t, v);
	return bput(b, t, 4);
}

/* A request's arguments. */
struct rd { const unsigned char *p; size_t left; int bad; };

static uint32_t rd32(struct rd *r)
{
	uint32_t v;

	if (r->left < 4) { r->bad = 1; return 0; }
	v = r->p[0] | r->p[1] << 8 | r->p[2] << 16 | (uint32_t)r->p[3] << 24;
	r->p += 4;
	r->left -= 4;
	return v;
}

static uint64_t rd64(struct rd *r)
{
	uint64_t lo = rd32(r);

	return lo | (uint64_t)rd32(r) << 32;
}

/* A string, copied into `dst` (PATH_MAX) with its NUL. */
static int rdstr(struct rd *r, char *dst)
{
	uint32_t n = rd32(r);

	if (r->bad || n >= PATH_MAX || r->left < n) { r->bad = 1; return -1; }
	memcpy(dst, r->p, n);
	dst[n] = 0;
	r->p += n;
	r->left -= n;
	return 0;
}

static void put_stat(struct buf *b, const struct stat *st)
{
	unsigned char t[112];

	put32(t, st->st_mode);
	put32(t + 4, st->st_uid);
	put32(t + 8, st->st_gid);
	put32(t + 12, st->st_blksize);
	put64(t + 16, st->st_dev);
	put64(t + 24, st->st_ino);
	put64(t + 32, st->st_nlink);
	put64(t + 40, st->st_rdev);
	put64(t + 48, st->st_size);
	put64(t + 56, st->st_blocks);
	put64(t + 64, st->st_atim.tv_sec);
	put64(t + 72, st->st_atim.tv_nsec);
	put64(t + 80, st->st_mtim.tv_sec);
	put64(t + 88, st->st_mtim.tv_nsec);
	put64(t + 96, st->st_ctim.tv_sec);
	put64(t + 104, st->st_ctim.tv_nsec);
	bput(b, t, sizeof(t));
}

#define MAX_FILE	(512u << 20)
#define MAX_READ	(4u << 20)

/* READFILE: all of a file; errno on failure. */
static int read_whole(const char *path, struct buf *b)
{
	struct stat st;
	size_t want;
	int fd = open(path, O_RDONLY | O_CLOEXEC), e;

	if (fd < 0)
		return errno;
	if (fstat(fd, &st)) {
		e = errno;
		close(fd);
		return e;
	}
	if (S_ISDIR(st.st_mode)) {
		close(fd);
		return EISDIR;
	}
	want = st.st_size > 0 ? st.st_size : 4096;
	for (;;) {
		ssize_t n;

		if (b->len > MAX_FILE) {
			close(fd);
			return EFBIG;
		}
		if (bgrow(b, want > 65536 ? want : 65536)) {
			close(fd);
			return ENOMEM;
		}
		n = read(fd, b->p + b->len, b->cap - b->len);
		if (n < 0 && errno == EINTR)
			continue;
		if (n < 0) {
			e = errno;
			close(fd);
			return e;
		}
		if (!n)
			break;
		b->len += n;
		want = 65536;
	}
	close(fd);
	return 0;
}

/* ---- Process and socket service: spawning, name lookup ---- */

static sigset_t base_mask;	/* the signal mask children get */
static sigset_t par_mask;	/* this process's (SIGCHLD is blocked once there are async children) */
static int sigfd = -1;
static int jobfd[2] = { -1, -1 };	/* the requests done by threads: see fs_start() */
static int areadev = -1;	/* /dev/kwshm, whose closing (exit, exec) takes back the export: see op_area() */

/* A string argument, allocated. */
static char *rdstr_n(struct rd *r, size_t *len)
{
	uint32_t n = rd32(r);
	char *d;

	if (r->bad || r->left < n) {
		r->bad = 1;
		return NULL;
	}
	d = malloc(n + 1);
	if (!d) {
		r->bad = 1;
		return NULL;
	}
	memcpy(d, r->p, n);
	d[n] = 0;
	r->p += n;
	r->left -= n;
	if (len)
		*len = n;
	return d;
}

static char *rdstr_a(struct rd *r)
{
	return rdstr_n(r, NULL);
}

#define SPAWN_MAPS	32
#define SPAWN_TO_MAX	1024

struct spawnreq {
	char *file, *cwd;
	char **argv, **envp;
	uint32_t argc, envc;
	unsigned int flags, uid, gid;
	unsigned char stdio[3];
	int stdin_fd;	/* with stdio[0] 1: this file is the child's stdin, not a pipe (-1: a pipe) */
	/* The child's descriptor `to` is this process's `from` (the program's open files). */
	struct { uint32_t to, from; } map[SPAWN_MAPS];
	uint32_t maps;
};

static void spawn_free(struct spawnreq *q)
{
	free(q->file);
	free(q->cwd);
	for (uint32_t i = 0; q->argv && i < q->argc; i++)
		free(q->argv[i]);
	for (uint32_t i = 0; q->envp && i < q->envc; i++)
		free(q->envp[i]);
	free(q->argv);
	free(q->envp);
	memset(q, 0, sizeof(*q));
}

/* The SPAWN arguments; -1 when they are wrong. */
static int spawn_parse(struct rd *r, struct spawnreq *q)
{
	memset(q, 0, sizeof(*q));
	q->stdin_fd = -1;
	q->file = rdstr_a(r);
	q->argc = rd32(r);
	if (r->bad || q->argc > r->left)
		goto bad;
	q->argv = calloc(q->argc + 1, sizeof(char *));
	if (!q->argv)
		goto bad;
	for (uint32_t i = 0; i < q->argc; i++)
		q->argv[i] = rdstr_a(r);
	q->envc = rd32(r);
	if (r->bad || q->envc > r->left)
		goto bad;
	q->envp = calloc(q->envc + 1, sizeof(char *));
	if (!q->envp)
		goto bad;
	for (uint32_t i = 0; i < q->envc; i++)
		q->envp[i] = rdstr_a(r);
	q->cwd = rdstr_a(r);
	if (r->left < 1)
		goto bad;
	q->flags = r->p[0];
	r->p++;
	r->left--;
	q->uid = rd32(r);
	q->gid = rd32(r);
	if (r->bad || r->left < 3)
		goto bad;
	memcpy(q->stdio, r->p, 3);
	r->p += 3;
	r->left -= 3;
	if (q->flags & 2) {
		q->maps = rd32(r);
		if (r->bad || q->maps > SPAWN_MAPS)
			goto bad;
		for (uint32_t i = 0; i < q->maps; i++) {
			q->map[i].to = rd32(r);
			q->map[i].from = rd32(r);
			if (r->bad || q->map[i].to >= SPAWN_TO_MAX)
				goto bad;
		}
	}
	if (!q->file)
		goto bad;
	return 0;
bad:
	/* Partly filled arrays: the counts say how far they go. */
	for (uint32_t i = 0; q->argv && i < q->argc; i++)
		if (!q->argv[i])
			q->argc = i;
	for (uint32_t i = 0; q->envp && i < q->envc; i++)
		if (!q->envp[i])
			q->envc = i;
	spawn_free(q);
	return -1;
}

/*
 * fork + exec. `par` get this side's ends of the stdio socket pairs (or
 * -1). Returns the pid, or -errno of the failed step (exec's included).
 */
static pid_t do_spawn(const struct spawnreq *q, int par[3])
{
	int chd[3] = { -1, -1, -1 }, ep[2], i, err = 0, above = 3;
	sigset_t all;
	pid_t pid;

	for (i = 0; i < 3; i++)
		par[i] = -1;
	/* Only what is open, and not this process's own connection. */
	for (uint32_t m = 0; m < q->maps; m++) {
		int from = q->map[m].from;

		if (from < 0 || from == s || from == sigfd || from == jobfd[0] || from == jobfd[1] || from == areadev || fcntl(from, F_GETFD) < 0)
			return -EBADF;
		if ((int)q->map[m].to >= above)
			above = q->map[m].to + 1;
	}
	for (i = 0; i < 3 && !err; i++) {
		if (q->stdio[i] == 1 && i == 0 && q->stdin_fd >= 0) {
			chd[0] = q->stdin_fd;
		} else if (q->stdio[i] == 1) {
			int sv[2];

			if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, sv)) {
				err = errno;
				break;
			}
			par[i] = sv[0];
			chd[i] = sv[1];
		} else if (q->stdio[i] == 0) {
			chd[i] = open("/dev/null", i ? O_WRONLY : O_RDONLY);
			if (chd[i] < 0)
				err = errno;
		} else {
			chd[i] = i;
		}
	}
	if (!err && pipe2(ep, O_CLOEXEC))
		err = errno;
	if (err)
		goto fail;
	sigfillset(&all);
	sigprocmask(SIG_SETMASK, &all, NULL);
	pid = fork();
	if (!pid) {
		int from[SPAWN_MAPS];

		for (int sig = 1; sig < 32; sig++)
			if (sig != SIGKILL && sig != SIGSTOP)
				signal(sig, SIG_DFL);
		sigprocmask(SIG_SETMASK, &base_mask, NULL);
		if (q->flags & 1)
			setsid();
		/* Out of the way of every target first, so no dup2() overwrites a source. */
		ep[1] = fcntl(ep[1], F_DUPFD_CLOEXEC, above);
		for (uint32_t m = 0; m < q->maps; m++) {
			from[m] = fcntl(q->map[m].from, F_DUPFD_CLOEXEC, above);
			if (from[m] < 0)
				goto child_fail;
		}
		for (i = 0; i < 3; i++) {
			if (chd[i] != i && chd[i] < above)
				chd[i] = fcntl(chd[i], F_DUPFD_CLOEXEC, above);
		}
		for (i = 0; i < 3; i++) {
			if (chd[i] == i)
				fcntl(i, F_SETFD, 0);
			else if (dup2(chd[i], i) < 0)
				goto child_fail;
		}
		for (uint32_t m = 0; m < q->maps; m++) {
			int to = q->map[m].to, fl;

			if (dup2(from[m], to) < 0)
				goto child_fail;
			/* One of our sockets as its stdio: what most programs read and write blocks (libuv does this too). */
			if (to < 3 && (fl = fcntl(to, F_GETFL)) >= 0 && (fl & O_NONBLOCK))
				fcntl(to, F_SETFL, fl & ~O_NONBLOCK);
		}
		if (q->cwd && q->cwd[0] && chdir(q->cwd))
			goto child_fail;
		if (q->gid != 0xffffffffu && setgid(q->gid))
			goto child_fail;
		if (q->uid != 0xffffffffu && setuid(q->uid))
			goto child_fail;
		environ = q->envp;
		execvp(q->file, q->argv);
child_fail:
		err = errno;
		(void)!write(ep[1], &err, sizeof(err));
		_exit(127);
	}
	sigprocmask(SIG_SETMASK, &par_mask, NULL);
	close(ep[1]);
	if (pid < 0) {
		err = errno;
		close(ep[0]);
		goto fail;
	}
	for (i = 0; i < 3; i++)
		if (q->stdio[i] != 2 && chd[i] >= 0)
			close(chd[i]);
	{
		int e = 0;
		ssize_t n;

		do
			n = read(ep[0], &e, sizeof(e));
		while (n < 0 && errno == EINTR);
		close(ep[0]);
		if (n == sizeof(e)) {
			waitpid(pid, NULL, 0);
			for (i = 0; i < 3; i++) {
				if (par[i] >= 0)
					close(par[i]);
				par[i] = -1;
			}
			return -e;
		}
	}
	return pid;
fail:
	for (i = 0; i < 3; i++) {
		if (par[i] >= 0)
			close(par[i]);
		par[i] = -1;
		if (q->stdio[i] != 2 && chd[i] >= 0)
			close(chd[i]);
	}
	return -err;
}

static int64_t mono_ms(void)
{
	struct timespec t;

	clock_gettime(CLOCK_MONOTONIC, &t);
	return (int64_t)t.tv_sec * 1000 + t.tv_nsec / 1000000;
}

static int fd_nonblock(int fd)
{
	return fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK);
}

/*
 * SPAWNSYNC (FSREQ op 27): the SPAWN arguments (file, u32 argc, argc str,
 * u32 envc, envc str, cwd (str, empty: the guest process's), u8 flags (bit 0
 * detached, bit 1 descriptors follow), u32 uid, gid (0xffffffff: unchanged),
 * u8 stdio[3] (0 ignore, 1 pipe, 2 inherit this process's own fd), with bit 1
 * u32 n and n times u32 to, u32 from (the child's fd `to` is this process's
 * fd `from`, over stdio's); file is searched in the new PATH, u32 timeout ms (0: none),
 * u32 kill signal, u32 maxBuffer (0: none), str input file (a file of the
 * guest to be the child's stdin, "": none), then the input bytes. Runs the
 * process to its end here (this process serves nothing else meanwhile, as
 * the JS program that asked is blocked too). Answer: i32 spawn errno (0
 * ok), u32 pid, u8 how (0 exit, 1 signal), i32 status or signal, u8 flags
 * (bit 0 timed out, 1 maxBuffer exceeded), u32 n, stdout, u32 n, stderr.
 */
static int op_spawnsync(struct rd *r, struct buf *b)
{
	struct spawnreq q;
	int par[3], rc = 0, status = 0, exited = 0, flags = 0, open_rd = 0;
	uint32_t timeout, ksig, maxb;
	const unsigned char *in;
	size_t inlen, inoff = 0;
	struct buf ob[3] = { { 0 }, { 0 }, { 0 } };
	int64_t deadline = 0, tick = 1;
	char *ifile;
	pid_t pid;

	if (spawn_parse(r, &q))
		return EINVAL;
	timeout = rd32(r);
	ksig = rd32(r);
	maxb = rd32(r);
	ifile = rdstr_a(r);
	if (r->bad) {
		free(ifile);
		spawn_free(&q);
		return EINVAL;
	}
	if (ifile[0] && q.stdio[0] == 1) {
		q.stdin_fd = open(ifile, O_RDONLY | O_CLOEXEC);
		if (q.stdin_fd < 0) {
			rc = errno;
			free(ifile);
			spawn_free(&q);
			return rc;
		}
	}
	free(ifile);
	in = r->p;
	inlen = r->left;
	pid = do_spawn(&q, par);
	spawn_free(&q);
	if (pid < 0) {
		bput32(b, -pid);
		return 0;
	}
	bput32(b, 0);
	bput32(b, pid);
	if (timeout)
		deadline = mono_ms() + timeout;
	for (int i = 0; i < 3; i++)
		if (par[i] >= 0)
			fd_nonblock(par[i]);
	if (par[0] >= 0 && !inlen) {
		shutdown(par[0], SHUT_WR);
		close(par[0]);
		par[0] = -1;
	}
	for (int i = 1; i < 3; i++)
		open_rd += par[i] >= 0;
	while (!exited || open_rd) {
		struct pollfd p[3];
		int wait = -1, stop = 0;
		int64_t now = mono_ms();

		if (deadline)
			wait = deadline > now ? deadline - now : 0;
		if (!exited && !open_rd && (wait < 0 || wait > tick))
			wait = tick;	/* no pipe to wake on: look at the child now and then */
		for (int i = 0; i < 3; i++) {
			p[i].fd = par[i];
			p[i].events = i ? POLLIN : POLLOUT;
			p[i].revents = 0;
		}
		if (poll(p, 3, wait) < 0 && errno != EINTR)
			break;
		if (!exited) {
			pid_t w = waitpid(pid, &status, WNOHANG);

			if (w == pid)
				exited = 1;
			else if (tick < 20)
				tick *= 2;
		}
		if (par[0] >= 0 && p[0].revents) {
			ssize_t w = send(par[0], in + inoff, inlen - inoff, MSG_NOSIGNAL);

			if (w > 0)
				inoff += w;
			if (inoff >= inlen || (w < 0 && errno != EAGAIN && errno != EINTR)) {
				shutdown(par[0], SHUT_WR);
				close(par[0]);
				par[0] = -1;
			}
		}
		for (int i = 1; i < 3; i++) {
			if (par[i] < 0 || !p[i].revents)
				continue;
			if (bgrow(&ob[i], 65536)) {
				rc = ENOMEM;
				goto out;
			}
			ssize_t got = recv(par[i], ob[i].p + ob[i].len, 65536, 0);

			if (got > 0) {
				ob[i].len += got;
				if (maxb && ob[1].len + ob[2].len > maxb) {
					flags |= 2;
					stop = 1;
				}
			} else if (got == 0 || (errno != EAGAIN && errno != EINTR)) {
				close(par[i]);
				par[i] = -1;
				open_rd--;
			}
		}
		if (deadline && mono_ms() >= deadline && (!exited || open_rd)) {
			flags |= 1;
			stop = 1;
		}
		if (stop) {
			/*
			 * As SyncProcessRunner::Kill(): one signal, the pipes closed
			 * with what was read kept (more than maxBuffer too), and then
			 * only the child is waited for.
			 */
			deadline = 0;
			maxb = 0;
			if (!exited)
				kill(pid, ksig ? (int)ksig : SIGTERM);
			for (int i = 0; i < 3; i++) {
				if (par[i] >= 0)
					close(par[i]);
				par[i] = -1;
			}
			open_rd = 0;
		}
	}
	if (!exited)
		waitpid(pid, &status, 0);
	{
		unsigned char t[6];

		t[0] = WIFSIGNALED(status);
		put32(t + 1, WIFSIGNALED(status) ? WTERMSIG(status) : WEXITSTATUS(status));
		t[5] = flags;
		bput(b, t, 6);
	}
	for (int i = 1; i < 3; i++) {
		bput32(b, ob[i].len);
		if (ob[i].len)
			bput(b, ob[i].p, ob[i].len);
	}
out:
	for (int i = 0; i < 3; i++) {
		if (par[i] >= 0)
			close(par[i]);
		free(ob[i].p);
	}
	return rc;
}

/* KILL (op 28): u32 pid (as i32: negative is a process group), u32 signal. */
static int op_kill(struct rd *r)
{
	int pid = (int32_t)rd32(r);
	int sig = rd32(r);

	return r->bad ? EINVAL : kill(pid, sig) ? errno : 0;
}

/*
 * LOOKUP (op 29): str host, u8 family (0 any, 4, 6), then maybe u32 AI_
 * flags -> (u8 family, u8 len, address)*; a failure is 1000 + the
 * getaddrinfo error.
 */
static int op_lookup(struct rd *r, struct buf *b)
{
	char host[PATH_MAX];
	struct addrinfo hints = { .ai_socktype = SOCK_STREAM }, *res, *a;
	int rc, fam;

	if (rdstr(r, host) || !r->left)
		return EINVAL;
	fam = r->p[0];
	r->p++;
	r->left--;
	if (r->left)
		hints.ai_flags = rd32(r) & (AI_ADDRCONFIG | AI_V4MAPPED | AI_ALL);
	hints.ai_family = fam == 4 ? AF_INET : fam == 6 ? AF_INET6 : AF_UNSPEC;
	rc = getaddrinfo(host, NULL, &hints, &res);
	if (rc)
		return 1000 + (rc < 0 ? -rc : rc);
	for (a = res; a; a = a->ai_next) {
		char txt[INET6_ADDRSTRLEN + 1];
		const void *src;

		if (a->ai_family == AF_INET)
			src = &((struct sockaddr_in *)a->ai_addr)->sin_addr;
		else if (a->ai_family == AF_INET6)
			src = &((struct sockaddr_in6 *)a->ai_addr)->sin6_addr;
		else
			continue;
		if (!inet_ntop(a->ai_family, src, txt, sizeof(txt)))
			continue;
		if (bgrow(b, 2 + strlen(txt)))
			break;
		b->p[b->len++] = a->ai_family == AF_INET ? 4 : 6;
		b->p[b->len++] = strlen(txt);
		bput(b, txt, strlen(txt));
	}
	freeaddrinfo(res);
	return 0;
}

/* LOOKUPSERVICE (op 52): str address, u32 port -> str host, str service; a failure as LOOKUP's. */
static int op_lookupservice(struct rd *r, struct buf *b)
{
	char addr[PATH_MAX], host[NI_MAXHOST], serv[NI_MAXSERV], ps[16];
	struct addrinfo hints = { .ai_socktype = SOCK_STREAM, .ai_flags = AI_NUMERICHOST | AI_NUMERICSERV }, *res;
	const char *out[2] = { host, serv };
	int rc;

	if (rdstr(r, addr))
		return EINVAL;
	snprintf(ps, sizeof(ps), "%u", rd32(r));
	if (r->bad)
		return EINVAL;
	rc = getaddrinfo(addr, ps, &hints, &res);
	if (rc)
		return 1000 + (rc < 0 ? -rc : rc);
	rc = getnameinfo(res->ai_addr, res->ai_addrlen, host, sizeof(host), serv, sizeof(serv), NI_NAMEREQD);
	freeaddrinfo(res);
	if (rc)
		return 1000 + (rc < 0 ? -rc : rc);
	for (int i = 0; i < 2; i++)
		if (bput32(b, strlen(out[i])) || bput(b, out[i], strlen(out[i])))
			return ENOMEM;
	return 0;
}

static int op_spawn(struct rd *r, struct buf *b);
static int op_watch(struct rd *r);
static int op_chanfd(struct rd *r, struct buf *b);
static int op_sockopt(struct rd *r, struct buf *b);
static int op_pair(struct rd *r, struct buf *b);
static int op_bind(struct rd *r, struct buf *b);
static int op_listen(struct rd *r, struct buf *b);
static int op_open(struct rd *r, struct buf *b);
static int op_dupfd(struct rd *r, struct buf *b);
static int op_udpbind(struct rd *r);
static int op_udpfd(struct rd *r, struct buf *b);
static int op_udpctl(struct rd *r, struct buf *b);
static int op_ifaddrs(struct buf *b);
static int op_area(struct rd *r, struct buf *b);

/* The ops, numbered as js/nodecompat/protocol.ts. The answer's errno is
 * patched in at b->p[0..4]; `r` is past id and op. */
/* A signal that ends this process: give the terminal back first (SA_RESETHAND: raise() then kills). */
static void tty_signal(int sig)
{
	tty_restore();
	raise(sig);
}

static void ensure_sigfd(void);

/*
 * TTY (op 31): u32 mode: 0 the terminal as it was, 1 raw (as libuv sets it
 * for Node's setRawMode), 2 leave it. All of them start the reports of
 * window size changes (SVCEVT on channel 0, kind 13: u16 rows, u16 cols).
 */
static int op_tty(struct rd *r)
{
	static const int fatal[] = { SIGHUP, SIGINT, SIGQUIT, SIGTERM };
	uint32_t mode = rd32(r);
	struct termios t;

	if (r->bad)
		return EINVAL;
	ensure_sigfd();
	if (mode == 0)
		tty_restore();
	if (mode != 1 || tty_is_raw)
		return 0;
	if (tcgetattr(0, &tty_saved))
		return errno;
	t = tty_saved;
	t.c_iflag &= ~(BRKINT | ICRNL | INPCK | ISTRIP | IXON);
	t.c_oflag |= ONLCR;
	t.c_cflag |= CS8;
	t.c_lflag &= ~(ECHO | ICANON | IEXTEN | ISIG);
	t.c_cc[VMIN] = 1;
	t.c_cc[VTIME] = 0;
	for (size_t i = 0; i < sizeof(fatal) / sizeof(fatal[0]); i++) {
		struct sigaction sa = { .sa_handler = tty_signal, .sa_flags = SA_RESETHAND | SA_NODEFER };
		struct sigaction old;

		if (!sigaction(fatal[i], NULL, &old) && old.sa_handler == SIG_DFL)
			sigaction(fatal[i], &sa, NULL);
	}
	if (tcsetattr(0, TCSADRAIN, &t))
		return errno;
	tty_is_raw = 1;
	return 0;
}

/* ---- What the process itself has or is ---- */

static int op_signal(struct rd *r);

/* Where this process's arguments are, for its title (as libuv does it); they were copied before the first one is set. */
static char *title_at;
static size_t title_max;

/* EXECVE (op 65): this process becomes another program; the host's connection closes with it. */
static int op_execve(struct rd *r)
{
	struct spawnreq q = { 0 };
	int e = EINVAL;

	q.file = rdstr_a(r);
	q.argc = rd32(r);
	if (r->bad || q.argc > r->left || !(q.argv = calloc(q.argc + 1, sizeof(char *)))) {
		q.argc = 0;
		goto out;
	}
	for (uint32_t i = 0; i < q.argc; i++)
		q.argv[i] = rdstr_a(r);
	q.envc = rd32(r);
	if (r->bad || q.envc > r->left || !(q.envp = calloc(q.envc + 1, sizeof(char *)))) {
		q.envc = 0;
		goto out;
	}
	for (uint32_t i = 0; i < q.envc; i++)
		q.envp[i] = rdstr_a(r);
	if (r->bad)
		goto out;
	tty_restore();
	signal(SIGPIPE, SIG_DFL);
	signal(SIGXFSZ, SIG_DFL);
	sigprocmask(SIG_SETMASK, &base_mask, NULL);
	for (int i = 0; i < 3; i++)
		fcntl(i, F_SETFD, 0);
	execve(q.file, q.argv, q.envp);
	e = errno;
	sigprocmask(SIG_SETMASK, &par_mask, NULL);
	signal(SIGPIPE, SIG_IGN);
	signal(SIGXFSZ, SIG_IGN);
out:
	spawn_free(&q);
	return e;
}

/* CREDS (op 62): u32 what (0 umask, 1 setuid, 2 seteuid, 3 setgid, 4 setegid, 5 setgroups), u32 n, n times u32 -> for umask u32, the one before. */
static int op_creds(struct rd *r, struct buf *b)
{
	uint32_t what = rd32(r), n = rd32(r);
	gid_t v[1024] = { 0 };

	if (r->bad || n > sizeof(v) / sizeof(v[0]) || (what != 5 && n != 1))
		return EINVAL;
	for (uint32_t i = 0; i < n; i++)
		v[i] = rd32(r);
	if (r->bad)
		return EINVAL;
	switch (what) {
	case 0:
		return bput32(b, umask(v[0])) ? ENOMEM : 0;
	case 1:
		return setuid(v[0]) ? errno : 0;
	case 2:
		return seteuid(v[0]) ? errno : 0;
	case 3:
		return setgid(v[0]) ? errno : 0;
	case 4:
		return setegid(v[0]) ? errno : 0;
	case 5:
		return setgroups(n, v) ? errno : 0;
	}
	return EINVAL;
}

/* IDS (op 60): -> u32 ppid, uid, euid, gid, egid, umask, then the groups. */
static int op_ids(struct buf *b)
{
	gid_t g[1024];
	int n = getgroups(sizeof(g) / sizeof(g[0]), g);
	mode_t m = umask(0);

	umask(m);
	if (n < 0)
		return errno;
	bput32(b, getppid());
	bput32(b, getuid());
	bput32(b, geteuid());
	bput32(b, getgid());
	bput32(b, getegid());
	bput32(b, m);
	for (int i = 0; i < n; i++)
		bput32(b, g[i]);
	return 0;
}

/* OUT (op 68): u32 fd, bytes: all of them, also where the descriptor does not block. */
static int op_out(struct rd *r)
{
	int fd = rd32(r);

	if (r->bad)
		return EINVAL;
	while (r->left) {
		ssize_t n = write(fd, r->p, r->left);

		if (n >= 0) {
			r->p += n;
			r->left -= n;
		} else if (errno == EAGAIN) {
			struct pollfd pf = { .fd = fd, .events = POLLOUT };

			poll(&pf, 1, -1);
		} else if (errno != EINTR) {
			return errno;
		}
	}
	return 0;
}

static int do_fs(unsigned int op, struct rd *r, struct buf *b)
{
	char p1[PATH_MAX], p2[PATH_MAX];
	struct stat st;

	switch (op) {
	case 1: {	/* STAT: str path, u8 follow -> stat */
		unsigned int follow;

		if (rdstr(r, p1))
			return EINVAL;
		follow = r->left ? r->p[0] : 1;
		if (follow ? stat(p1, &st) : lstat(p1, &st))
			return errno;
		put_stat(b, &st);
		return 0;
	}
	case 2: {	/* FSTAT: i32 fd -> stat */
		int fd = rd32(r);

		if (r->bad)
			return EINVAL;
		if (fstat(fd, &st))
			return errno;
		put_stat(b, &st);
		return 0;
	}
	case 3: {	/* OPEN: str path, i32 flags, u32 mode -> i32 fd */
		unsigned int flags, mode;
		int fd;

		if (rdstr(r, p1))
			return EINVAL;
		flags = rd32(r);
		mode = rd32(r);
		if (r->bad)
			return EINVAL;
		fd = open(p1, flags | O_CLOEXEC, mode);
		if (fd < 0)
			return errno;
		bput32(b, fd);
		return 0;
	}
	case 4: {	/* CLOSE: i32 fd */
		int fd = rd32(r);

		/* Not the program's: with it the area would go. */
		if (fd >= 0 && fd == areadev)
			return EBADF;
		return r->bad ? EINVAL : close(fd) ? errno : 0;
	}
	case 5: {	/* READ: i32 fd, u32 len, i64 pos (-1: the file's offset) -> bytes */
		int fd = rd32(r);
		uint32_t len = rd32(r);
		int64_t pos = rd64(r);
		size_t got = 0;

		if (r->bad)
			return EINVAL;
		if (len > MAX_READ)
			len = MAX_READ;
		if (bgrow(b, len))
			return ENOMEM;
		while (got < len) {
			ssize_t n = pos < 0 ? read(fd, b->p + b->len + got, len - got)
					    : pread(fd, b->p + b->len + got, len - got, pos + got);

			if (n < 0 && errno == EINTR)
				continue;
			if (n < 0)
				return got ? (b->len += got, 0) : errno;
			if (!n)
				break;
			got += n;
			if (pos < 0)
				break;	/* one read, like read(2): a pipe or terminal gives what is there */
		}
		b->len += got;
		return 0;
	}
	case 6: {	/* WRITE: i32 fd, i64 pos, bytes -> u32 n */
		int fd = rd32(r);
		int64_t pos = rd64(r);
		size_t done = 0;

		if (r->bad)
			return EINVAL;
		while (done < r->left) {
			ssize_t n = pos < 0 ? write(fd, r->p + done, r->left - done)
					    : pwrite(fd, r->p + done, r->left - done, pos + done);

			if (n < 0 && errno == EINTR)
				continue;
			if (n < 0)
				return done ? (bput32(b, done), 0) : errno;
			done += n;
		}
		bput32(b, done);
		return 0;
	}
	case 7: {	/* READDIR: str path -> repeated u8 d_type, str name (no . and ..) */
		DIR *d;
		struct dirent *e;

		if (rdstr(r, p1))
			return EINVAL;
		d = opendir(p1);
		if (!d)
			return errno;
		while ((e = readdir(d))) {
			size_t n = strlen(e->d_name);

			if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, ".."))
				continue;
			if (bgrow(b, 5 + n)) {
				closedir(d);
				return ENOMEM;
			}
			b->p[b->len++] = e->d_type;
			put32(b->p + b->len, n);
			b->len += 4;
			memcpy(b->p + b->len, e->d_name, n);
			b->len += n;
		}
		closedir(d);
		return 0;
	}
	case 8: {	/* MKDIR: str path, u32 mode */
		unsigned int mode;

		if (rdstr(r, p1))
			return EINVAL;
		mode = rd32(r);
		return mkdir(p1, mode) ? errno : 0;
	}
	case 9:		/* RMDIR: str path */
		return rdstr(r, p1) ? EINVAL : rmdir(p1) ? errno : 0;
	case 10:	/* UNLINK: str path */
		return rdstr(r, p1) ? EINVAL : unlink(p1) ? errno : 0;
	case 11:	/* RENAME: str from, str to */
		return rdstr(r, p1) || rdstr(r, p2) ? EINVAL : rename(p1, p2) ? errno : 0;
	case 12: {	/* READLINK: str path -> bytes */
		ssize_t n;

		if (rdstr(r, p1))
			return EINVAL;
		n = readlink(p1, p2, sizeof(p2));
		if (n < 0)
			return errno;
		bput(b, p2, n);
		return 0;
	}
	case 13:	/* SYMLINK: str target, str path */
		return rdstr(r, p1) || rdstr(r, p2) ? EINVAL : symlink(p1, p2) ? errno : 0;
	case 14: {	/* REALPATH: str path -> bytes */
		char out[PATH_MAX];

		if (rdstr(r, p1))
			return EINVAL;
		if (!realpath(p1, out))
			return errno;
		bput(b, out, strlen(out));
		return 0;
	}
	case 15: {	/* CHMOD: str path, u32 mode */
		unsigned int mode;

		if (rdstr(r, p1))
			return EINVAL;
		mode = rd32(r);
		return chmod(p1, mode) ? errno : 0;
	}
	case 16: {	/* UTIMES: str path, i64 atime_s, i64 atime_ns, i64 mtime_s, i64 mtime_ns */
		struct timespec ts[2];

		if (rdstr(r, p1))
			return EINVAL;
		ts[0].tv_sec = rd64(r);
		ts[0].tv_nsec = rd64(r);
		ts[1].tv_sec = rd64(r);
		ts[1].tv_nsec = rd64(r);
		return r->bad ? EINVAL : utimensat(AT_FDCWD, p1, ts, 0) ? errno : 0;
	}
	case 17: {	/* FTRUNCATE: i32 fd, i64 len */
		int fd = rd32(r);
		int64_t len = rd64(r);

		return r->bad ? EINVAL : ftruncate(fd, len) ? errno : 0;
	}
	case 18: {	/* FSYNC: i32 fd */
		int fd = rd32(r);

		return r->bad ? EINVAL : fsync(fd) ? errno : 0;
	}
	case 19: {	/* ACCESS: str path, i32 mode */
		int mode;

		if (rdstr(r, p1))
			return EINVAL;
		mode = rd32(r);
		return access(p1, mode) ? errno : 0;
	}
	case 20: {	/* MKDTEMP: str template (ends in XXXXXX) -> bytes path */
		if (rdstr(r, p1))
			return EINVAL;
		if (!mkdtemp(p1))
			return errno;
		bput(b, p1, strlen(p1));
		return 0;
	}
	case 21:	/* READFILE: str path -> bytes */
		return rdstr(r, p1) ? EINVAL : read_whole(p1, b);
	case 22: {	/* WRITEFILE: str path, i32 flags, u32 mode, bytes */
		unsigned int flags, mode;
		size_t done = 0;
		int fd, e = 0;

		if (rdstr(r, p1))
			return EINVAL;
		flags = rd32(r);
		mode = rd32(r);
		if (r->bad)
			return EINVAL;
		fd = open(p1, flags | O_CLOEXEC, mode);
		if (fd < 0)
			return errno;
		while (done < r->left) {
			ssize_t n = write(fd, r->p + done, r->left - done);

			if (n < 0 && errno == EINTR)
				continue;
			if (n < 0) {
				e = errno;
				break;
			}
			done += n;
		}
		close(fd);
		return e;
	}
	case 23:	/* LINK: str existing, str new */
		return rdstr(r, p1) || rdstr(r, p2) ? EINVAL : link(p1, p2) ? errno : 0;
	case 24: {	/* CHOWN: str path, u32 uid, u32 gid, u8 follow */
		unsigned int uid, gid;

		if (rdstr(r, p1))
			return EINVAL;
		uid = rd32(r);
		gid = rd32(r);
		return r->bad ? EINVAL : chown(p1, uid, gid) ? errno : 0;
	}
	case 25: {	/* TRUNCATE: str path, i64 len */
		int64_t len;

		if (rdstr(r, p1))
			return EINVAL;
		len = rd64(r);
		return r->bad ? EINVAL : truncate(p1, len) ? errno : 0;
	}
	case 27:	/* SPAWNSYNC: see op_spawnsync() */
		return op_spawnsync(r, b);
	case 28:	/* KILL: i32 pid (negative: a process group), u32 signal */
		return op_kill(r);
	case 30:	/* SPAWN: u32 channel, the SPAWN arguments (see op_spawn) */
		return op_spawn(r, b);
	case 31:	/* TTY: u32 mode (see op_tty) */
		return op_tty(r);
	case 32: {	/* FCHMOD: i32 fd, u32 mode */
		int fd = rd32(r);
		unsigned int mode = rd32(r);

		return r->bad ? EINVAL : fchmod(fd, mode) ? errno : 0;
	}
	case 33: {	/* FCHOWN: i32 fd, u32 uid, u32 gid */
		int fd = rd32(r);
		unsigned int uid = rd32(r), gid = rd32(r);

		return r->bad ? EINVAL : fchown(fd, uid, gid) ? errno : 0;
	}
	case 34: {	/* LCHOWN: str path, u32 uid, u32 gid */
		unsigned int uid, gid;

		if (rdstr(r, p1))
			return EINVAL;
		uid = rd32(r);
		gid = rd32(r);
		return r->bad ? EINVAL : lchown(p1, uid, gid) ? errno : 0;
	}
	case 35: {	/* FUTIMES: i32 fd, i64 atime_s, atime_ns, mtime_s, mtime_ns */
		int fd = rd32(r);
		struct timespec ts[2];

		ts[0].tv_sec = rd64(r);
		ts[0].tv_nsec = rd64(r);
		ts[1].tv_sec = rd64(r);
		ts[1].tv_nsec = rd64(r);
		return r->bad ? EINVAL : futimens(fd, ts) ? errno : 0;
	}
	case 36: {	/* LUTIMES: as UTIMES, of a link itself */
		struct timespec ts[2];

		if (rdstr(r, p1))
			return EINVAL;
		ts[0].tv_sec = rd64(r);
		ts[0].tv_nsec = rd64(r);
		ts[1].tv_sec = rd64(r);
		ts[1].tv_nsec = rd64(r);
		return r->bad ? EINVAL : utimensat(AT_FDCWD, p1, ts, AT_SYMLINK_NOFOLLOW) ? errno : 0;
	}
	case 37: {	/* STATFS: str path -> u64 type, bsize, frsize, blocks, bfree, bavail, files, ffree */
		struct statfs sf;
		unsigned char v[64];

		if (rdstr(r, p1))
			return EINVAL;
		if (statfs(p1, &sf))
			return errno;
		put64(v, sf.f_type);
		put64(v + 8, sf.f_bsize);
		put64(v + 16, sf.f_frsize);
		put64(v + 24, sf.f_blocks);
		put64(v + 32, sf.f_bfree);
		put64(v + 40, sf.f_bavail);
		put64(v + 48, sf.f_files);
		put64(v + 56, sf.f_ffree);
		return bput(b, v, sizeof(v)) ? ENOMEM : 0;
	}
	case 39:	/* WATCH: see op_watch() */
		return op_watch(r);
	case 45:	/* PAIR: see op_pair() */
		return op_pair(r, b);
	case 46:	/* BIND: see op_bind() */
		return op_bind(r, b);
	case 47:	/* LISTEN: see op_listen() */
		return op_listen(r, b);
	case 48:	/* OPEN: see op_open() */
		return op_open(r, b);
	case 49:	/* DUPFD: see op_dupfd() */
		return op_dupfd(r, b);
	case 50:	/* CHANFD: see op_chanfd() */
		return op_chanfd(r, b);
	case 51:	/* SOCKOPT: see op_sockopt() */
		return op_sockopt(r, b);
	case 52:	/* LOOKUPSERVICE: see op_lookupservice() */
		return op_lookupservice(r, b);
	case 40:	/* UDPBIND: see op_udpbind() */
		return op_udpbind(r);
	case 41:	/* UDPFD: see op_udpfd() */
		return op_udpfd(r, b);
	case 42:	/* UDPCTL: see op_udpctl() */
		return op_udpctl(r, b);
	case 43:	/* IFADDRS: see op_ifaddrs() */
		return op_ifaddrs(b);
	case 38: {	/* FDATASYNC: i32 fd */
		int fd = rd32(r);

		return r->bad ? EINVAL : fdatasync(fd) ? errno : 0;
	}
	case 60:	/* IDS: see op_ids() */
		return op_ids(b);
	case 61: {	/* UNAME: -> sysname, version, release, machine, nodename, each ended by a NUL */
		struct utsname u;

		if (uname(&u))
			return errno;
		bput(b, u.sysname, strlen(u.sysname) + 1);
		bput(b, u.version, strlen(u.version) + 1);
		bput(b, u.release, strlen(u.release) + 1);
		bput(b, u.machine, strlen(u.machine) + 1);
		bput(b, u.nodename, strlen(u.nodename) + 1);
		return 0;
	}
	case 62:	/* CREDS: see op_creds() */
		return op_creds(r, b);
	case 63: {	/* PRIORITY: u32 set, i32 pid, i32 priority -> i32 the priority */
		uint32_t set = rd32(r);
		int pid = rd32(r), prio = rd32(r);

		if (r->bad)
			return EINVAL;
		if (set)
			return setpriority(PRIO_PROCESS, pid, prio) ? errno : 0;
		errno = 0;
		prio = getpriority(PRIO_PROCESS, pid);
		return prio == -1 && errno ? errno : bput32(b, prio) ? ENOMEM : 0;
	}
	case 64:	/* TITLE: str */
		if (rdstr(r, p1))
			return EINVAL;
		if (title_max) {
			size_t n = strlen(p1);

			if (n >= title_max)
				n = title_max - 1;
			memset(title_at, 0, title_max);
			memcpy(title_at, p1, n);
		}
		prctl(PR_SET_NAME, p1);
		return 0;
	case 65:	/* EXECVE: str path, u32 argc, argc str, u32 envc, envc str; answered only when it failed */
		return op_execve(r);
	case 66:	/* SIGNAL: see op_signal() */
		return op_signal(r);
	case 67:	/* STDIN: u32 whether the STDIN that was not answered yet still waits for one */
		want_stdin = !!rd32(r) && !in_eof;
		return 0;
	case 68:	/* OUT: see op_out() */
		return op_out(r);
	case 70:	/* AREA: see op_area() */
		return op_area(r, b);
	case 29:	/* LOOKUP: str host, u8 family -> (u8 family, u8 n, address)* */
		return op_lookup(r, b);
	case 26: {	/* CHDIR: str path (this process: what getcwd() says to the host's later relative opens) */
		return rdstr(r, p1) ? EINVAL : chdir(p1) ? errno : 0;
	}
	}
	return ENOSYS;
}

/*
 * One FSREQ: u32 id, u16 op, arguments. The answer goes out as FSRESP frames
 * of at most 60000 bytes, queued: the answers to requests that came together
 * leave together (handle_input).
 */
#define FS_JOIN		32768	/* bytes of answers sent as one, about */

static unsigned int fs_run(unsigned int op, const unsigned char *args, size_t len, struct buf *b)
{
	struct rd r = { args, len, 0 };
	unsigned int e;

	bput32(b, 0);
	e = do_fs(op, &r, b);
	if (e) {
		b->len = 0;
		bput32(b, e);
	}
	return e;
}

static void fs_answer(uint32_t id, unsigned int e, struct buf b)
{
	unsigned char frame[5];
	size_t off = 0;

	if (!b.p) {
		static unsigned char enomem[4];

		put32(enomem, ENOMEM);
		b.p = enomem;
		b.len = 4;
	}
	put32(b.p, e);
	do {
		size_t n = b.len - off > 60000 ? 60000 : b.len - off;

		put32(frame, id);
		frame[4] = off + n >= b.len;
		eq_put(T_FSRESP, frame, 5, b.p + off, n);
		if (BACKLOG() >= FS_JOIN)
			drain_out();
		off += n;
	} while (off < b.len);
	if (b.cap)
		free(b.p);
}

#define FS_SYNC	0x8000	/* in the op: the program is blocked on this call */
static int look_due;	/* such a call was answered: look at the area once the answer is out */

/*
 * What may wait for another process (the other end of a FIFO, a name server)
 * runs on a thread of its own, as on libuv's: here it would hold up all other
 * requests and channels, also those that end the wait. The thread only runs
 * do_fs() and hands the result to the main loop through jobfd.
 */
struct job {
	uint32_t id;
	unsigned int op, e;
	int sync;
	struct buf b;
	size_t len;
	unsigned char args[];
};

static void *job_run(void *arg)
{
	struct job *j = arg;

	j->e = fs_run(j->op, j->args, j->len, &j->b);
	while (write(jobfd[1], &j, sizeof(j)) < 0 && errno == EINTR)
		;
	return NULL;
}

static void jobs_done(void)
{
	struct job *j;

	while (read(jobfd[0], &j, sizeof(j)) == sizeof(j)) {
		fs_answer(j->id, j->e, j->b);
		look_due |= j->sync;
		free(j);
	}
}

static int is_fifo(const char *path)
{
	struct stat st;

	return !stat(path, &st) && S_ISFIFO(st.st_mode);
}

static int fs_may_wait(unsigned int op, struct rd r)
{
	char path[PATH_MAX];
	struct pollfd p;
	struct stat st;
	int64_t pos;

	switch (op) {
	case 3:		/* OPEN */
	case 22:	/* WRITEFILE */
		return !rdstr(&r, path) && !(rd32(&r) & (O_NONBLOCK | O_DIRECTORY)) && is_fifo(path);
	case 21:	/* READFILE */
		return !rdstr(&r, path) && is_fifo(path);
	case 5:		/* READ */
		p = (struct pollfd){ .fd = rd32(&r), .events = POLLIN };
		rd32(&r);
		pos = rd64(&r);
		return !r.bad && pos < 0 && p.fd >= 0 && !poll(&p, 1, 0);
	case 6:		/* WRITE */
		p = (struct pollfd){ .fd = rd32(&r), .events = POLLOUT };
		pos = rd64(&r);
		if (r.bad || pos >= 0 || p.fd < 0)
			return 0;
		if (!poll(&p, 1, 0))
			return 1;
		/* There is room, but maybe not for all of it. */
		return r.left > PIPE_BUF && !fstat(p.fd, &st) && !S_ISREG(st.st_mode);
	case 29:	/* LOOKUP */
	case 52:	/* LOOKUPSERVICE */
		return 1;
	}
	return 0;
}

/* 0 if the request runs on a thread now. */
static int fs_start(uint32_t id, unsigned int op, int sync, const unsigned char *args, size_t len)
{
	struct job *j;
	pthread_attr_t a;
	sigset_t all, old;
	pthread_t t;
	int e;

	if (jobfd[0] < 0) {
		if (pipe2(jobfd, O_CLOEXEC))
			return errno;
		fd_nonblock(jobfd[0]);
	}
	j = calloc(1, sizeof(*j) + len);
	if (!j)
		return ENOMEM;
	j->id = id;
	j->op = op;
	j->sync = sync;
	j->len = len;
	memcpy(j->args, args, len);
	pthread_attr_init(&a);
	pthread_attr_setdetachstate(&a, PTHREAD_CREATE_DETACHED);
	pthread_attr_setstacksize(&a, 256 * 1024);
	/* Signals are the main thread's. */
	sigfillset(&all);
	pthread_sigmask(SIG_SETMASK, &all, &old);
	e = pthread_create(&t, &a, job_run, j);
	pthread_sigmask(SIG_SETMASK, &old, NULL);
	pthread_attr_destroy(&a);
	if (e)
		free(j);
	return e;
}

static void area_sync(void);

static void fs_request(const unsigned char *f, size_t len)
{
	static int started;
	struct buf b = { 0 };
	uint32_t id;
	unsigned int op, e;
	int sync;

	if (len < 6)
		return;
	if (!started) {
		struct rlimit files;

		/* The host runs a program as Node does: it gets EPIPE and EFBIG rather than their signals, and finds 0 to 2 open. */
		started = 1;
		signal(SIGPIPE, SIG_IGN);
		signal(SIGXFSZ, SIG_IGN);
		for (int i = 0; i < 3; i++)
			if (fcntl(i, F_GETFD) < 0 && errno == EBADF)
				open("/dev/null", O_RDWR);
		/* As many as it may have, for its children too, also as Node does. */
		if (!getrlimit(RLIMIT_NOFILE, &files) && files.rlim_cur < files.rlim_max) {
			files.rlim_cur = files.rlim_max;
			setrlimit(RLIMIT_NOFILE, &files);
		}
	}
	id = f[0] | f[1] << 8 | f[2] << 16 | (uint32_t)f[3] << 24;
	op = f[4] | f[5] << 8;
	sync = !!(op & FS_SYNC);
	op &= ~FS_SYNC;
	if (sync)
		area_sync();
	f += 6;
	len -= 6;
	if (fs_may_wait(op, (struct rd){ f, len, 0 }) && !fs_start(id, op, sync, f, len))
		return;
	e = fs_run(op, f, len, &b);
	fs_answer(id, e, b);
	look_due |= sync;
}

/* ---- Synchronous calls through shared memory (js/nodecompat/direct.ts) ---- */

/* From the kernel's include/uapi/linux/kwshm.h, as in kwshm.c. */
struct kwshm_export {
	int32_t fd;
	uint32_t flags;
	uint64_t offset;
	uint64_t length;
	uint64_t size;
	uint32_t id;
	uint32_t pages;
};
#define KWSHM_IOC_EXPORT	_IOWR(0xBB, 0x00, struct kwshm_export)

#define AREA_SIZE	(256 * 1024)
#define AREA_DATA	64
#define AREA_ROOM	(AREA_SIZE - AREA_DATA)
#define OTHER_WAY	(-1)

enum { ASLEEP, LOOKING, ASKED, TAKEN, ANSWERED, LEFT };

struct area {
	_Atomic uint32_t state, op, length, err;
	unsigned char proof[16], pad[AREA_DATA - 32], data[AREA_ROOM];
};
_Static_assert(sizeof(struct area) == AREA_SIZE, "struct area");

/*
 * How long to look after an answer, and what counts as a short gap between an
 * answer and the next call (as js/core/spin.ts: only after a short gap, and
 * not after two looks in a row that found nothing). A call that came by the
 * socket had the socket's way in its gap.
 */
#define LOOK_US		500
/*
 * The clock is a system call (there is no vDSO), the state word a load: this
 * many looks at the word for one at the clock.
 */
#define LOOK_SPINS	256
/*
 * How often the other input is looked at (poll()) and the CPU offered to
 * others (sched_yield()): often while nothing comes, as the program may have
 * sent something by the socket instead; seldom while calls come.
 */
#define PEEK_IDLE_US	50
#define PEEK_BUSY_US	1000

static struct area *area;
static unsigned char *area_args;	/* the arguments of a call, out of the program's reach */
static uint32_t area_id;
static int looking;			/* the state word is ours to look at */
static int look_misses = 2;
static int64_t look_last;		/* when the last answer went out, either way */

static int64_t mono_us(void)
{
	struct timespec t;

	clock_gettime(CLOCK_MONOTONIC, &t);
	return (int64_t)t.tv_sec * 1000000 + t.tv_nsec / 1000;
}

/* /dev/kwshm, or a node made from /proc/misc when /dev has no devtmpfs (as kwshm.c). */
static int open_kwshm(void)
{
	char buf[4096], node[40], *p;
	unsigned int minor;
	int fd = open("/dev/kwshm", O_RDWR | O_CLOEXEC), n, e;

	if (fd >= 0 || errno != ENOENT)
		return fd;
	fd = open("/proc/misc", O_RDONLY | O_CLOEXEC);
	n = fd < 0 ? -1 : read(fd, buf, sizeof(buf) - 1);
	if (fd >= 0)
		close(fd);
	buf[n > 0 ? n : 0] = 0;
	p = strstr(buf, " kwshm\n");
	while (p && p > buf && p[-1] != '\n')
		p--;
	if (!p || sscanf(p, "%u kwshm", &minor) != 1) {
		errno = ENODEV;
		return -1;
	}
	snprintf(node, sizeof(node), "/tmp/.kwshm-%d", getpid());
	unlink(node);
	if (mknod(node, S_IFCHR | 0600, makedev(10, minor)))
		return -1;
	fd = open(node, O_RDWR | O_CLOEXEC);
	e = errno;
	unlink(node);
	errno = e;
	return fd;
}

/*
 * AREA (op 70): 16 bytes, which go to the area so that the host knows it for
 * this process's -> u32 the export's id, the same each time. The
 * export and the mapping keep the memory, so the memfd itself is closed; both
 * end with this process or its exec.
 */
static int op_area(struct rd *r, struct buf *b)
{
	struct kwshm_export x = { .fd = -1 };
	void *map = MAP_FAILED;
	int e;

	if (r->left != sizeof(area->proof))
		return EINVAL;
	if (area) {
		memcpy(area->proof, r->p, sizeof(area->proof));
		return bput32(b, area_id) ? ENOMEM : 0;
	}
	/* With one CPU, looking would only keep it from whoever is to ask. */
	if (sysconf(_SC_NPROCESSORS_ONLN) < 2)
		return ENODEV;
	areadev = open_kwshm();
	if (areadev < 0)
		return errno;
	x.fd = memfd_create("kwcmd", MFD_CLOEXEC);
	if (x.fd < 0 || ftruncate(x.fd, AREA_SIZE))
		goto fail;
	map = mmap(NULL, AREA_SIZE, PROT_READ | PROT_WRITE, MAP_SHARED, x.fd, 0);
	if (map == MAP_FAILED)
		goto fail;
	area_args = malloc(AREA_ROOM);
	if (!area_args || bgrow(b, 4)) {
		errno = ENOMEM;
		goto fail;
	}
	if (ioctl(areadev, KWSHM_IOC_EXPORT, &x))
		goto fail;
	close(x.fd);
	area = map;
	memcpy(area->proof, r->p, sizeof(area->proof));
	area_id = x.id;
	bput32(b, area_id);
	return 0;
fail:
	e = errno;
	free(area_args);
	area_args = NULL;
	if (map != MAP_FAILED)
		munmap(map, AREA_SIZE);
	if (x.fd >= 0)
		close(x.fd);
	close(areadev);
	areadev = -1;
	return e;
}

/*
 * Whether a call is to go the other way: it is no plain file system call, it
 * may wait for another process, or its answer may not fit. Besides READ,
 * READFILE and READDIR the answers are at most a path (PATH_MAX).
 */
static int area_refuses(unsigned int op, struct rd r)
{
	char path[PATH_MAX];
	struct rd q = r;
	struct stat st;

	switch (op) {
	case 5:		/* READ: not run and then refused, it moves the file's offset */
		rd32(&q);
		if (rd32(&q) > AREA_ROOM)
			return 1;
		break;
	case 21:	/* READFILE: a device or a pipe gives its bytes once. A file that says less than it has (/proc) is seen after. */
		return !rdstr(&q, path) && !stat(path, &st) && !S_ISDIR(st.st_mode) &&
		       (!S_ISREG(st.st_mode) || st.st_size > AREA_ROOM);
	case 1 ... 4:
	case 6 ... 20:
	case 22 ... 26:
	case 32 ... 38:
		break;
	default:
		return 1;
	}
	return fs_may_wait(op, r);
}

/* The call in the area, which is TAKEN. */
static void area_serve(void)
{
	static struct buf b;	/* kept: a large one is an mmap() and its page faults each time */
	unsigned int op = atomic_load_explicit(&area->op, memory_order_relaxed);
	size_t len = atomic_load_explicit(&area->length, memory_order_relaxed), n = 0;
	int e = OTHER_WAY;

	if (len <= AREA_ROOM) {
		memcpy(area_args, area->data, len);
		if (!area_refuses(op, (struct rd){ area_args, len, 0 })) {
			b.len = 0;
			e = fs_run(op, area_args, len, &b);
			if (!b.p)
				e = ENOMEM;
			else if (!e)
				n = b.len - 4;
			/* Only READFILE and READDIR get here with too much, and can be run again. */
			if (n > AREA_ROOM) {
				e = OTHER_WAY;
				n = 0;
			}
		}
	}
	if (n)
		memcpy(area->data, b.p + 4, n);
	atomic_store_explicit(&area->length, n, memory_order_relaxed);
	atomic_store_explicit(&area->err, e, memory_order_relaxed);
	atomic_store(&area->state, ANSWERED);
	if (b.cap > 1 << 20) {
		free(b.p);
		b = (struct buf){ 0 };
	}
}

/* A blocked program's call came by the socket. */
static void area_sync(void)
{
	if (area && mono_us() - look_last < LOOK_US)
		look_misses = 0;
}

/* The answer to one is out: look for the next, if that has paid. */
static void area_start(void)
{
	uint32_t was = ASLEEP;

	look_due = 0;
	if (!area)
		return;
	look_last = mono_us();
	if (look_misses >= 2)
		return;
	/* Not ASLEEP: it is LOOKING still, or an answer the program has yet to read; one we LEFT is the program's. */
	looking = atomic_compare_exchange_strong(&area->state, &was, LOOKING) || (was >= LOOKING && was <= ANSWERED);
}

/* Stop looking: 0 if there is a call to serve first. */
static int area_stop(void)
{
	uint32_t was = LOOKING;

	if (!atomic_compare_exchange_strong(&area->state, &was, ASLEEP) && was == ANSWERED)
		if (!atomic_compare_exchange_strong(&area->state, &was, LEFT) && was == LOOKING)
			atomic_compare_exchange_strong(&area->state, &was, ASLEEP);
	return was != ASKED;
}

/*
 * Serve the calls in the area until none came for LOOK_US (0, not looking any
 * more), or until there is other input (poll()'s result for `p`; to be called
 * again). Nothing served here changes what `p` was made from.
 */
static int area_look(struct pollfd *p, int n)
{
	static int64_t peeked;

	for (;;) {
		uint32_t st = LOOKING;
		int64_t now;

		for (int i = 0; i < LOOK_SPINS; i++) {
			st = atomic_load(&area->state);
			if (st != LOOKING && st != ANSWERED)
				break;
		}
		if (st == ASKED && atomic_compare_exchange_strong(&area->state, &st, TAKEN)) {
			area_serve();
			look_misses = 0;
			now = look_last = mono_us();
		} else if (st != LOOKING && st != ANSWERED) {
			/* The program took its call back, and asks by the socket. */
			looking = 0;
			return 0;
		} else {
			now = mono_us();
			if (now - look_last >= LOOK_US && area_stop()) {
				look_misses++;
				looking = 0;
				return 0;
			}
		}
		if (now - peeked >= (now - look_last >= PEEK_IDLE_US ? PEEK_IDLE_US : PEEK_BUSY_US)) {
			int r;

			sched_yield();
			peeked = now;
			r = poll(p, n, 0);
			if (r)
				return r;
		}
	}
}

/* ---- Process and socket service: channels ---- */

#define MAXCH		4096
#define CH_PROC		1
#define CH_SOCK		2
#define CH_LISTEN	3
#define CH_WATCH	4
#define CH_SIGNAL	8
#define CH_DGRAM	5
#define EV_DATA		3
#define EV_EOF		4
#define EV_EXIT		5
#define EV_WACK		6
#define EV_CONNECTED	7
#define EV_CONNERR	8
#define EV_LISTENING	9
#define EV_LISTENERR	10
#define EV_ACCEPTED	11
#define EV_STREAMERR	12
#define EV_WATCHED	14
#define EV_DGRAM	15
#define EV_SENT		16
#define EV_DGRAMERR	17
#define EV_HANDLE	20
#define BIND_V6ONLY	1	/* libuv's UV_TCP_IPV6ONLY and UV_TCP_REUSEPORT */
#define BIND_REUSEPORT	2
#define BIND_READABLE	4	/* a path others may read (UV_READABLE), write */
#define BIND_WRITABLE	8
#define READ_MAX	60000
#define BACKLOG_MAX	(1u << 20)	/* queued toward the host: stop reading above this */
#define CREDIT_MAX	(4u << 20)
#define NCAND		8
#define ADDR_MAX	(6 + 108)

struct chan {
	uint32_t id;
	int kind, exited, freed;
	pid_t pid;
	int rfd[3];		/* what each stream reads from (-1) */
	int wfd;		/* what stream 0 writes to (-1) */
	uint32_t credit[3];
	int reof[3];
	unsigned char *wq;	/* writes the fd did not take yet */
	size_t wlen, woff;
	int weof;
	int drain;		/* freed by the host: closes once what was written is out */
	int connecting;
	struct sockaddr_storage cand[NCAND];
	socklen_t candlen[NCAND];
	int ncand, icand;
	int signo;		/* CH_SIGNAL */
	char name[NAME_MAX + 1];	/* CH_WATCH: the watched path's own name; a bound socket: its path */
	int ipc;		/* sockets may come with what it reads */
	int sfd;		/* a socket to send with the byte at `sat` of wq (-1) */
	size_t sat;
	struct dgram *dg;	/* CH_DGRAM */
};

/* As libuv's uv_fs_event. */
#define WATCH_CHANGE	(IN_ATTRIB | IN_MODIFY)
#define WATCH_RENAME	(IN_CREATE | IN_DELETE | IN_DELETE_SELF | IN_MOVE_SELF | IN_MOVED_FROM | IN_MOVED_TO)

static struct chan *chans[MAXCH];
static int nchans;		/* the slots above were never used */
static uint32_t acc_id;

static struct chan *chan_find(uint32_t id)
{
	for (int i = 0; i < nchans; i++)
		if (chans[i] && chans[i]->id == id)
			return chans[i];
	return NULL;
}

static struct chan *chan_new(uint32_t id, int kind)
{
	for (int i = 0; i < MAXCH; i++) {
		if (!chans[i]) {
			struct chan *c = calloc(1, sizeof(*c));

			if (!c)
				return NULL;
			c->id = id;
			c->kind = kind;
			c->wfd = c->sfd = -1;
			for (int j = 0; j < 3; j++)
				c->rfd[j] = -1;
			chans[i] = c;
			if (i >= nchans)
				nchans = i + 1;
			return c;
		}
	}
	return NULL;
}

static void dgram_free(struct chan *c);

/* A channel's record is kept while a child it started is not reaped. */
static void chan_close_fds(struct chan *c)
{
	dgram_free(c);
	for (int i = 0; i < 3; i++) {
		if (c->rfd[i] >= 0 && c->rfd[i] != c->wfd)
			close(c->rfd[i]);
		c->rfd[i] = -1;
	}
	if (c->wfd >= 0)
		close(c->wfd);
	c->wfd = -1;
	if (c->sfd >= 0)
		close(c->sfd);
	c->sfd = -1;
	if (c->kind != CH_WATCH && c->name[0])
		unlink(c->name);	/* as libuv does */
	free(c->wq);
	c->wq = NULL;
	c->wlen = c->woff = 0;
}

static void chan_release(struct chan *c)
{
	for (int i = 0; i < nchans; i++)
		if (chans[i] == c)
			chans[i] = NULL;
	free(c);
}

static void evt(uint32_t chan, unsigned int kind, const void *d, size_t n)
{
	unsigned char h[5];

	put32(h, chan);
	h[4] = kind;
	eq_put(T_SVCEVT, h, 5, d, n);
}

static void evt_i32(uint32_t chan, unsigned int kind, int v)
{
	unsigned char t[4];

	put32(t, v);
	evt(chan, kind, t, 4);
}

static void evt_stream(uint32_t chan, unsigned int kind, int stream, int err)
{
	unsigned char t[5];

	t[0] = stream;
	put32(t + 1, err);
	evt(chan, kind, t, kind == EV_STREAMERR ? 5 : 1);
}

/* Stream 0 did not take what was written: STREAMERR, and u8 1 to tell it from a failed read. */
static void evt_werr(uint32_t chan, int err)
{
	unsigned char t[6] = { 0 };

	put32(t + 1, err);
	t[5] = 1;
	evt(chan, EV_STREAMERR, t, 6);
}

/* u8 family (4, 6, 0 UNIX), u32 port, str */
static size_t put_addr(unsigned char *p, const struct sockaddr_storage *sa)
{
	char txt[110] = "";
	unsigned int fam = 0, port = 0;
	size_t n;

	if (sa->ss_family == AF_INET) {
		const struct sockaddr_in *a = (const void *)sa;

		inet_ntop(AF_INET, &a->sin_addr, txt, sizeof(txt));
		fam = 4;
		port = ntohs(a->sin_port);
	} else if (sa->ss_family == AF_INET6) {
		const struct sockaddr_in6 *a = (const void *)sa;

		inet_ntop(AF_INET6, &a->sin6_addr, txt, sizeof(txt));
		fam = 6;
		port = ntohs(a->sin6_port);
	} else if (sa->ss_family == AF_UNIX) {
		const struct sockaddr_un *a = (const void *)sa;

		strncpy(txt, a->sun_path, sizeof(txt) - 1);
	}
	n = strlen(txt);
	p[0] = fam;
	put32(p + 1, port);
	p[5] = n;
	memcpy(p + 6, txt, n);
	return 6 + n;
}

/* The local and remote addresses of a connected socket, after the channel's event header. */
static size_t put_addrs(unsigned char *p, int fd, const struct sockaddr_storage *peer)
{
	struct sockaddr_storage loc;
	socklen_t l = sizeof(loc);
	size_t n;

	memset(&loc, 0, sizeof(loc));
	if (getsockname(fd, (struct sockaddr *)&loc, &l))
		memset(&loc, 0, sizeof(loc));
	n = put_addr(p, &loc);
	if (peer) {
		n += put_addr(p + n, peer);
	} else {
		struct sockaddr_storage rem;

		l = sizeof(rem);
		memset(&rem, 0, sizeof(rem));
		if (getpeername(fd, (struct sockaddr *)&rem, &l))
			memset(&rem, 0, sizeof(rem));
		n += put_addr(p + n, &rem);
	}
	return n;
}

/* Stream `st` of the channel is over (its fd stays until FREE). */
static void stream_end(struct chan *c, int st, int err)
{
	if (c->reof[st])
		return;
	c->reof[st] = 1;
	if (err)
		evt_stream(c->id, EV_STREAMERR, st, err);
	else
		evt_stream(c->id, EV_EOF, st, 0);
}

static void reap_children(void)
{
	for (int i = 0; i < nchans; i++) {
		struct chan *c = chans[i];
		int status;

		if (!c || c->pid <= 0 || c->exited)
			continue;
		if (waitpid(c->pid, &status, WNOHANG) != c->pid)
			continue;
		c->exited = 1;
		if (!c->freed) {
			unsigned char t[5];

			t[0] = WIFSIGNALED(status);
			put32(t + 1, WIFSIGNALED(status) ? WTERMSIG(status) : WEXITSTATUS(status));
			evt(c->id, EV_EXIT, t, 5);
		} else {
			chan_release(c);
		}
	}
}

static void ensure_sigfd(void)
{
	sigset_t m;

	if (sigfd >= 0)
		return;
	sigemptyset(&m);
	sigaddset(&m, SIGCHLD);
	sigaddset(&m, SIGWINCH);
	/* Blocked here from now on (the signalfd reports it); children get base_mask back, with it unblocked (do_spawn). */
	sigprocmask(SIG_BLOCK, &m, NULL);
	sigaddset(&par_mask, SIGCHLD);
	sigaddset(&par_mask, SIGWINCH);
	sigfd = signalfd(-1, &m, SFD_NONBLOCK | SFD_CLOEXEC);
}

/* The signals the program listens for, besides ensure_sigfd()'s, are blocked and reported by the signalfd; others do what they do. */
static void signals_update(void)
{
	sigset_t m;

	ensure_sigfd();
	par_mask = base_mask;
	sigemptyset(&m);
	sigaddset(&m, SIGCHLD);
	sigaddset(&m, SIGWINCH);
	for (int i = 0; i < nchans; i++)
		if (chans[i] && chans[i]->kind == CH_SIGNAL && !chans[i]->freed)
			sigaddset(&m, chans[i]->signo);
	for (int sig = 1; sig < NSIG; sig++)
		if (sigismember(&m, sig) == 1)
			sigaddset(&par_mask, sig);
	signalfd(sigfd, &m, 0);
	sigprocmask(SIG_SETMASK, &par_mask, NULL);
}

/* SIGNAL (FSREQ op 66): u32 channel, u32 number: until the channel is freed, that signal is an EV_DATA of it. */
static int op_signal(struct rd *r)
{
	uint32_t id = rd32(r), sig = rd32(r);
	struct chan *c;

	if (r->bad || !sig || sig >= NSIG || sig == SIGKILL || sig == SIGSTOP)
		return EINVAL;
	if (chan_find(id))
		return EEXIST;
	c = chan_new(id, CH_SIGNAL);
	if (!c)
		return EMFILE;
	c->signo = sig;
	signals_update();
	return 0;
}

/* WATCH (FSREQ op 39): u32 channel, str path; EV_WATCHED follows until the channel is freed. */
static int op_watch(struct rd *r)
{
	char path[PATH_MAX];
	uint32_t id = rd32(r);
	const char *base;
	struct chan *c;
	int fd, e;

	if (r->bad || rdstr(r, path))
		return EINVAL;
	if (chan_find(id))
		return EEXIST;
	fd = inotify_init1(IN_NONBLOCK | IN_CLOEXEC);
	if (fd < 0)
		return errno;
	if (inotify_add_watch(fd, path, WATCH_CHANGE | WATCH_RENAME) < 0) {
		e = errno;
		close(fd);
		return e;
	}
	c = chan_new(id, CH_WATCH);
	if (!c) {
		close(fd);
		return EMFILE;
	}
	c->rfd[0] = fd;
	base = strrchr(path, '/');
	snprintf(c->name, sizeof(c->name), "%s", base ? base + 1 : path);
	return 0;
}

/* SPAWN (FSREQ op 30): u32 channel, the SPAWN arguments -> u32 pid. A synchronous answer, so the host has the pid and a failed exec's errno at once. */
static int op_spawn(struct rd *r, struct buf *b)
{
	struct spawnreq q;
	struct chan *c;
	int par[3];
	uint32_t id = rd32(r);
	pid_t pid;

	if (r->bad)
		return EINVAL;
	if (chan_find(id))
		return EEXIST;
	if (spawn_parse(r, &q))
		return EINVAL;
	c = chan_new(id, CH_PROC);
	if (!c) {
		spawn_free(&q);
		return EMFILE;
	}
	ensure_sigfd();
	pid = do_spawn(&q, par);
	spawn_free(&q);
	if (pid < 0) {
		chan_release(c);
		return -pid;
	}
	c->pid = pid;
	c->wfd = par[0];
	c->rfd[1] = par[1];
	c->rfd[2] = par[2];
	for (int i = 0; i < 3; i++) {
		if (par[i] >= 0)
			fd_nonblock(par[i]);
		else if (i)
			c->reof[i] = 1;
	}
	if (par[1] < 0)
		evt_stream(id, EV_EOF, 1, 0);
	if (par[2] < 0)
		evt_stream(id, EV_EOF, 2, 0);
	bput32(b, pid);
	return 0;
}

/* ---- Datagram sockets (js/nodecompat/udpbinding.ts): what libuv's uv_udp_* do, but for what waits ---- */

#define DGRAM_MAX	65535
#define DGRAM_COST	64	/* credit a datagram takes besides its bytes (udpbinding.ts counts the same) */
#define DGRAM_ROUND	64	/* datagrams read of one socket before the others have their turn */
#define UDP_V6ONLY	1	/* libuv's UV_UDP_* */
#define UDP_REUSEADDR	4
#define UDP_REUSEPORT	8

/* A datagram the socket had no room for yet. */
struct dgout {
	struct dgout *next;
	socklen_t tolen;	/* 0: to the socket's peer */
	struct sockaddr_storage to;
	size_t len;
	unsigned char data[];
};

struct dgram {
	int family;
	int64_t credit;		/* what the host has room for; the kernel's buffer holds the rest and drops what is too much */
	struct dgout *out, **outend;
	unsigned char *part;	/* the start of a datagram that takes more than one frame */
	size_t partlen;
};

static void dgram_free(struct chan *c)
{
	struct dgram *g = c->dg;

	if (!g)
		return;
	while (g->out) {
		struct dgout *o = g->out;

		g->out = o->next;
		evt_i32(c->id, EV_SENT, ECANCELED);
		free(o);
	}
	free(g->part);
	free(g);
	c->dg = NULL;
}

/* As uv_ip4_addr() and uv_ip6_addr(): a numeric address, an IPv6 one with a zone maybe. */
static int ip_addr(int family, const char *txt, unsigned int port, struct sockaddr_storage *sa, socklen_t *len)
{
	memset(sa, 0, sizeof(*sa));
	if (family == 4) {
		struct sockaddr_in *a = (void *)sa;

		a->sin_family = AF_INET;
		a->sin_port = htons(port);
		*len = sizeof(*a);
		return inet_pton(AF_INET, txt, &a->sin_addr) == 1 ? 0 : EINVAL;
	}
	if (family == 6) {
		struct sockaddr_in6 *a = (void *)sa;
		char t[INET6_ADDRSTRLEN];
		size_t n = strcspn(txt, "%");

		if (n >= sizeof(t))
			return EINVAL;
		memcpy(t, txt, n);
		t[n] = 0;
		a->sin6_family = AF_INET6;
		a->sin6_port = htons(port);
		if (txt[n])
			a->sin6_scope_id = if_nametoindex(txt + n + 1);
		*len = sizeof(*a);
		return inet_pton(AF_INET6, t, &a->sin6_addr) == 1 ? 0 : EINVAL;
	}
	return EINVAL;
}

static unsigned int rd8(struct rd *r)
{
	if (r->left < 1) { r->bad = 1; return 0; }
	r->left--;
	return *r->p++;
}

/* u8 family (4, 6), u32 port, str address */
static int rd_ip(struct rd *r, struct sockaddr_storage *sa, socklen_t *len)
{
	char txt[PATH_MAX];
	unsigned int family = rd8(r), port = rd32(r);

	return rdstr(r, txt) || r->bad ? EINVAL : ip_addr(family, txt, port, sa, len);
}

static struct chan *dgram_find(uint32_t id)
{
	struct chan *c = chan_find(id);

	return c && c->dg && !c->freed && c->rfd[0] >= 0 ? c : NULL;
}

/* A channel for an open socket: an errno. */
static int dgram_add(uint32_t id, int fd, int family, struct chan **res)
{
	struct chan *c = chan_find(id) ? NULL : chan_new(id, CH_DGRAM);

	if (!c)
		return EMFILE;
	c->dg = calloc(1, sizeof(*c->dg));
	if (!c->dg) {
		chan_release(c);
		return ENOMEM;
	}
	c->dg->family = family;
	c->dg->outend = &c->dg->out;
	c->rfd[0] = fd;
	*res = c;
	return 0;
}

/* The channel's socket is kept where the bind fails, as libuv does: the next one tries again with it. */
static int dgram_bind(uint32_t id, const struct sockaddr_storage *sa, socklen_t len, unsigned int flags, struct chan **res)
{
	struct chan *c = dgram_find(id);
	int one = 1, e;

	if ((flags & ~(UDP_V6ONLY | UDP_REUSEADDR | UDP_REUSEPORT)) || ((flags & UDP_V6ONLY) && sa->ss_family != AF_INET6))
		return EINVAL;
	if (!c) {
		int fd = socket(sa->ss_family, SOCK_DGRAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);

		if (fd < 0)
			return errno;
		e = dgram_add(id, fd, sa->ss_family, &c);
		if (e) {
			close(fd);
			return e;
		}
	}
	*res = c;
	if ((flags & UDP_REUSEADDR) && setsockopt(c->rfd[0], SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one)))
		return errno;
	if ((flags & UDP_REUSEPORT) && setsockopt(c->rfd[0], SOL_SOCKET, SO_REUSEPORT, &one, sizeof(one)))
		return errno;
	if ((flags & UDP_V6ONLY) && setsockopt(c->rfd[0], IPPROTO_IPV6, IPV6_V6ONLY, &one, sizeof(one)))
		return errno;
	if (bind(c->rfd[0], (const struct sockaddr *)sa, len))
		return errno == EAFNOSUPPORT ? EINVAL : errno;
	return 0;
}

/* The channel's socket; one bound to any address and port where there is none yet. */
static int dgram_need(uint32_t id, int family, unsigned int flags, struct chan **res)
{
	struct sockaddr_storage any;
	socklen_t len;

	*res = dgram_find(id);
	if (*res)
		return 0;
	ip_addr(family == AF_INET6 ? 6 : 4, family == AF_INET6 ? "::" : "0.0.0.0", 0, &any, &len);
	return dgram_bind(id, &any, len, flags, res);
}

/* UDPBIND (FSREQ op 40): u32 channel, u32 flags (libuv's), u8 family, u32 port, str address */
static int op_udpbind(struct rd *r)
{
	uint32_t id = rd32(r), flags = rd32(r);
	struct sockaddr_storage sa;
	struct chan *c;
	socklen_t len;

	return rd_ip(r, &sa, &len) ? EINVAL : dgram_bind(id, &sa, len, flags, &c);
}

/* What a file descriptor is, as uv_guess_handle(): 0 TCP, 1 a terminal, 2 UDP, 3 a file, 4 a pipe, 5 unknown, 6 not open. */
static int fd_type(int fd, int *family)
{
	struct sockaddr_storage sa;
	socklen_t len = sizeof(sa), tl = sizeof(int);
	struct stat st;
	int type;

	*family = 0;
	if (fd < 0)
		return 6;
	if (isatty(fd))
		return 1;
	if (fstat(fd, &st))
		return errno == EBADF ? 6 : 5;
	if (S_ISREG(st.st_mode) || S_ISCHR(st.st_mode))
		return 3;
	if (S_ISFIFO(st.st_mode))
		return 4;
	if (!S_ISSOCK(st.st_mode) || getsockopt(fd, SOL_SOCKET, SO_TYPE, &type, &tl) || getsockname(fd, (struct sockaddr *)&sa, &len))
		return 5;
	*family = sa.ss_family;
	if (sa.ss_family == AF_INET || sa.ss_family == AF_INET6)
		return type == SOCK_STREAM ? 0 : type == SOCK_DGRAM ? 2 : 5;
	return sa.ss_family == AF_UNIX && type == SOCK_STREAM ? 4 : 5;
}

/* UDPFD (FSREQ op 41): u32 channel (0: only look), i32 fd -> u8 what it is. The channel takes over a datagram socket. */
static int op_udpfd(struct rd *r, struct buf *b)
{
	uint32_t id = rd32(r);
	int fd = rd32(r), family, e;
	unsigned char type;
	struct chan *c;

	if (r->bad)
		return EINVAL;
	type = fd_type(fd, &family);
	if (id) {
		if (type != 2)
			return type == 6 ? EBADF : EINVAL;
		if (chan_find(id))
			return EBUSY;
		e = dgram_add(id, fd, family, &c);
		if (e)
			return e;
		fd_nonblock(fd);
	}
	return bput(b, &type, 1) ? ENOMEM : 0;
}

static int put_name(struct buf *b, const struct sockaddr_storage *sa)
{
	unsigned char t[ADDR_MAX];

	return bput(b, t, put_addr(t, sa)) ? ENOMEM : 0;
}

/* An option of the socket's own family. */
static int dgram_opt(struct chan *c, int opt4, int opt6, int v)
{
	int six = c->dg->family == AF_INET6;

	return setsockopt(c->rfd[0], six ? IPPROTO_IPV6 : IPPROTO_IP, six ? opt6 : opt4, &v, sizeof(v)) ? errno : 0;
}

/* Join (or leave) a group, of one source or any; the errors are uv_udp_set_membership()'s and its like's. */
static int dgram_member(uint32_t id, int join, const char *source, const char *group, const char *iface)
{
	struct sockaddr_storage g, s, i;
	struct chan *c;
	socklen_t len;
	int e, rc;

	if (!ip_addr(4, group, 0, &g, &len)) {
		if (source && ip_addr(4, source, 0, &s, &len))
			return EINVAL;
		e = dgram_need(id, AF_INET, UDP_REUSEADDR, &c);
		if (e)
			return e;
		if (ip_addr(4, iface ? iface : "0.0.0.0", 0, &i, &len))
			return EINVAL;
		if (source) {
			struct ip_mreq_source m = {
				.imr_multiaddr = ((struct sockaddr_in *)&g)->sin_addr,
				.imr_interface = ((struct sockaddr_in *)&i)->sin_addr,
				.imr_sourceaddr = ((struct sockaddr_in *)&s)->sin_addr,
			};

			rc = setsockopt(c->rfd[0], IPPROTO_IP, join ? IP_ADD_SOURCE_MEMBERSHIP : IP_DROP_SOURCE_MEMBERSHIP, &m, sizeof(m));
		} else {
			struct ip_mreq m = {
				.imr_multiaddr = ((struct sockaddr_in *)&g)->sin_addr,
				.imr_interface = ((struct sockaddr_in *)&i)->sin_addr,
			};

			rc = setsockopt(c->rfd[0], IPPROTO_IP, join ? IP_ADD_MEMBERSHIP : IP_DROP_MEMBERSHIP, &m, sizeof(m));
		}
	} else {
		if (ip_addr(6, group, 0, &g, &len) || (source && ip_addr(6, source, 0, &s, &len)))
			return EINVAL;
		e = dgram_need(id, AF_INET6, UDP_REUSEADDR, &c);
		if (e)
			return e;
		if (ip_addr(6, iface ? iface : "::", 0, &i, &len))
			return EINVAL;
		if (source) {
			struct group_source_req m = { .gsr_interface = ((struct sockaddr_in6 *)&i)->sin6_scope_id };

			memcpy(&m.gsr_group, &g, sizeof(g));
			memcpy(&m.gsr_source, &s, sizeof(s));
			rc = setsockopt(c->rfd[0], IPPROTO_IPV6, join ? MCAST_JOIN_SOURCE_GROUP : MCAST_LEAVE_SOURCE_GROUP, &m, sizeof(m));
		} else {
			struct ipv6_mreq m = {
				.ipv6mr_multiaddr = ((struct sockaddr_in6 *)&g)->sin6_addr,
				.ipv6mr_interface = ((struct sockaddr_in6 *)&i)->sin6_scope_id,
			};

			rc = setsockopt(c->rfd[0], IPPROTO_IPV6, join ? IPV6_ADD_MEMBERSHIP : IPV6_DROP_MEMBERSHIP, &m, sizeof(m));
		}
	}
	return !rc ? 0 : errno == ENXIO ? ENODEV : errno;
}

/*
 * UDPCTL (FSREQ op 42): u32 channel, u8 what, its arguments. EBADF where the
 * channel has no socket yet; connect and the memberships make one, as libuv.
 */
static int op_udpctl(struct rd *r, struct buf *b)
{
	uint32_t id = rd32(r);
	unsigned int what = rd8(r);
	struct chan *c = dgram_find(id);
	struct sockaddr_storage sa;
	socklen_t len = sizeof(sa);
	int fd = c ? c->rfd[0] : -1, v, e;

	if (r->bad)
		return EINVAL;
	memset(&sa, 0, sizeof(sa));
	switch (what) {
	case 3:		/* connect: u8 family, u32 port, str address */
		if (rd_ip(r, &sa, &len))
			return EINVAL;
		e = dgram_need(id, sa.ss_family, 0, &c);
		if (e)
			return e;
		do
			v = connect(c->rfd[0], (struct sockaddr *)&sa, len);
		while (v && errno == EINTR);
		return v ? errno : 0;
	case 11:	/* join a group, 12 leave it: u8 with an interface, str group, str interface */
	case 12:
	case 13:	/* the same of one source, its str last */
	case 14: {
		char group[PATH_MAX], iface[PATH_MAX], source[PATH_MAX];
		unsigned int with = rd8(r);

		if (rdstr(r, group) || rdstr(r, iface) || (what > 12 && rdstr(r, source)))
			return EINVAL;
		return dgram_member(id, what & 1, what > 12 ? source : NULL, group, with ? iface : NULL);
	}
	}
	if (!c)
		return EBADF;
	switch (what) {
	case 0:		/* -> i32 its fd */
		return bput32(b, fd) ? ENOMEM : 0;
	case 1:		/* getsockname -> address */
		return getsockname(fd, (struct sockaddr *)&sa, &len) ? errno : put_name(b, &sa);
	case 2:		/* getpeername -> address */
		return getpeername(fd, (struct sockaddr *)&sa, &len) ? errno : put_name(b, &sa);
	case 4:		/* disconnect */
		sa.ss_family = AF_UNSPEC;
		return connect(fd, (struct sockaddr *)&sa, sizeof(sa)) ? errno : 0;
	case 5:		/* the receive buffer's size (0: only tell it) -> i32, 6 the send buffer's */
	case 6:
		v = rd32(r);
		len = sizeof(v);
		if (r->bad)
			return EINVAL;
		if (v ? setsockopt(fd, SOL_SOCKET, what == 5 ? SO_RCVBUF : SO_SNDBUF, &v, len) : getsockopt(fd, SOL_SOCKET, what == 5 ? SO_RCVBUF : SO_SNDBUF, &v, &len))
			return errno;
		return bput32(b, v) ? ENOMEM : 0;
	case 7:		/* TTL: i32 */
	case 8:		/* multicast TTL: i32 */
	case 9:		/* multicast loopback: i32 */
	case 10:	/* broadcast: i32 */
		v = rd32(r);
		if (r->bad)
			return EINVAL;
		if (what == 10)
			return setsockopt(fd, SOL_SOCKET, SO_BROADCAST, &v, sizeof(v)) ? errno : 0;
		return what == 7 ? dgram_opt(c, IP_TTL, IPV6_UNICAST_HOPS, v) : what == 8 ? dgram_opt(c, IP_MULTICAST_TTL, IPV6_MULTICAST_HOPS, v)
			: dgram_opt(c, IP_MULTICAST_LOOP, IPV6_MULTICAST_LOOP, v);
	case 15: {	/* the interface multicast goes out of: str one of its addresses */
		char txt[PATH_MAX];

		if (rdstr(r, txt))
			return EINVAL;
		if (!ip_addr(4, txt, 0, &sa, &len))
			return setsockopt(fd, IPPROTO_IP, IP_MULTICAST_IF, &((struct sockaddr_in *)&sa)->sin_addr, sizeof(struct in_addr)) ? errno : 0;
		if (!ip_addr(6, txt, 0, &sa, &len))
			return setsockopt(fd, IPPROTO_IPV6, IPV6_MULTICAST_IF, &((struct sockaddr_in6 *)&sa)->sin6_scope_id, sizeof(uint32_t)) ? errno : 0;
		return EINVAL;
	}
	}
	return EINVAL;
}

/* IFADDRS (FSREQ op 43): -> (u8 name's length, name, u8 loopback, 6 bytes hardware address, u32 scope, address, netmask)*, of what is up. */
static int op_ifaddrs(struct buf *b)
{
	struct ifaddrs *all, *a, *l;

	if (getifaddrs(&all))
		return errno;
	for (a = all; a; a = a->ifa_next) {
		unsigned char h[1 + IFNAMSIZ + 1 + 6 + 4] = { 0 }, t[2 * ADDR_MAX];
		struct sockaddr_storage sa = { 0 }, mask = { 0 };
		size_t n = strlen(a->ifa_name), alen;
		int fam = a->ifa_addr ? a->ifa_addr->sa_family : 0;

		if ((fam != AF_INET && fam != AF_INET6) || !(a->ifa_flags & IFF_UP) || !(a->ifa_flags & IFF_RUNNING) || n >= IFNAMSIZ)
			continue;
		alen = fam == AF_INET ? sizeof(struct sockaddr_in) : sizeof(struct sockaddr_in6);
		memcpy(&sa, a->ifa_addr, alen);
		if (a->ifa_netmask)
			memcpy(&mask, a->ifa_netmask, alen);
		mask.ss_family = fam;
		h[0] = n;
		memcpy(h + 1, a->ifa_name, n);
		h[1 + n] = !!(a->ifa_flags & IFF_LOOPBACK);
		for (l = all; l; l = l->ifa_next)
			if (l->ifa_addr && l->ifa_addr->sa_family == AF_PACKET && !strcmp(l->ifa_name, a->ifa_name))
				memcpy(h + 2 + n, ((struct sockaddr_ll *)l->ifa_addr)->sll_addr, 6);
		put32(h + 8 + n, fam == AF_INET6 ? ((struct sockaddr_in6 *)&sa)->sin6_scope_id : 0);
		alen = put_addr(t, &sa);
		alen += put_addr(t + alen, &mask);
		if (bput(b, h, 12 + n) || bput(b, t, alen)) {
			freeifaddrs(all);
			return ENOMEM;
		}
	}
	freeifaddrs(all);
	return 0;
}

/* One datagram: an errno. */
static int dgram_put(struct chan *c, const unsigned char *p, size_t len, const struct sockaddr_storage *to, socklen_t tolen)
{
	ssize_t n;

	do
		n = sendto(c->rfd[0], p, len, MSG_NOSIGNAL, tolen ? (const struct sockaddr *)to : NULL, tolen);
	while (n < 0 && errno == EINTR);
	return n < 0 ? errno : 0;
}

/* The datagrams that wait, as far as the socket takes them. */
static void dgram_flush(struct chan *c)
{
	struct dgram *g = c->dg;

	while (g->out) {
		struct dgout *o = g->out;
		int e = dgram_put(c, o->data, o->len, &o->to, o->tolen);

		if (e == EAGAIN)
			return;
		g->out = o->next;
		if (!g->out)
			g->outend = &g->out;
		evt_i32(c->id, EV_SENT, e);
		free(o);
	}
}

/*
 * SEND: u8 4 or 6 (the socket's family), bytes: a part of a datagram that does
 * not fit a frame; u8 0, u8 family, u32 port, str address (family 0: the peer
 * it is connected to), bytes: the rest or all of it. One EV_SENT each, in order.
 */
static void svc_dgsend(uint32_t id, struct rd *r)
{
	unsigned int more = rd8(r);
	struct sockaddr_storage to;
	socklen_t tolen = 0;
	struct chan *c = dgram_find(id);
	struct dgram *g;
	struct dgout *o;
	int e = 0;

	if (more && !c && dgram_need(id, more == 6 ? AF_INET6 : AF_INET, 0, &c))
		return;	/* the last part tells */
	if (!more) {
		if (r->left && r->p[0]) {
			e = rd_ip(r, &to, &tolen);
		} else {
			char txt[PATH_MAX];

			rd8(r);
			rd32(r);
			rdstr(r, txt);
		}
		if (r->bad)
			e = EINVAL;
		if (!e && !c)
			e = tolen ? dgram_need(id, to.ss_family, 0, &c) : EDESTADDRREQ;
		if (e) {
			evt_i32(id, EV_SENT, e);
			return;
		}
	}
	if (!c)
		return;
	g = c->dg;
	if (more || g->partlen) {
		/* (The host sends nothing longer than a datagram can be.) */
		if (g->partlen + r->left > 2 * DGRAM_MAX)
			return;
		if (!g->part && !(g->part = malloc(2 * DGRAM_MAX)))
			die(126, "out of memory");
		memcpy(g->part + g->partlen, r->p, r->left);
		g->partlen += r->left;
		if (more)
			return;
		r->p = g->part;
		r->left = g->partlen;
		g->partlen = 0;
	}
	if (!g->out) {
		e = dgram_put(c, r->p, r->left, &to, tolen);
		if (e != EAGAIN) {
			evt_i32(id, EV_SENT, e);
			return;
		}
	}
	o = malloc(sizeof(*o) + r->left);
	if (!o)
		die(126, "out of memory");
	o->next = NULL;
	o->tolen = tolen;
	if (tolen)
		o->to = to;
	o->len = r->left;
	memcpy(o->data, r->p, r->left);
	*g->outend = o;
	g->outend = &o->next;
}

static void dgram_read(struct chan *c)
{
	static unsigned char buf[DGRAM_MAX];

	for (int i = 0; i < DGRAM_ROUND && c->dg->credit > 0 && BACKLOG() <= BACKLOG_MAX; i++) {
		struct sockaddr_storage from;
		socklen_t fl = sizeof(from);
		unsigned char h[6 + ADDR_MAX];
		size_t off = 0;
		ssize_t n;

		memset(&from, 0, sizeof(from));
		n = recvfrom(c->rfd[0], buf, sizeof(buf), 0, (struct sockaddr *)&from, &fl);
		if (n < 0) {
			if (errno != EAGAIN && errno != EINTR)
				evt_i32(c->id, EV_DGRAMERR, errno);
			return;
		}
		c->dg->credit -= DGRAM_COST + n;
		put32(h, c->id);
		h[4] = EV_DGRAM;
		for (h[5] = 1; (size_t)n - off > READ_MAX; off += READ_MAX)
			eq_put(T_SVCEVT, h, 6, buf + off, READ_MAX);
		h[5] = 0;
		eq_put(T_SVCEVT, h, 6 + put_addr(h + 6, &from), buf + off, n - off);
	}
}

static int sock_open(const struct sockaddr_storage *a)
{
	int fd = socket(a->ss_family, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);

	if (fd >= 0 && a->ss_family != AF_UNIX) {
		int one = 1;

		setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
	}
	return fd;
}

/* Next candidate address; the errno of the last failure when none is left. */
static int connect_next(struct chan *c, int last_err)
{
	while (c->icand < c->ncand) {
		int i = c->icand++;
		int fd = c->rfd[0] >= 0 ? c->rfd[0] : sock_open(&c->cand[i]);	/* one that is bound (BIND) */

		if (fd < 0) {
			last_err = errno;
			continue;
		}
		if (!connect(fd, (struct sockaddr *)&c->cand[i], c->candlen[i]) || errno == EINPROGRESS) {
			c->rfd[0] = c->wfd = fd;
			c->connecting = 1;
			return 0;
		}
		last_err = errno;
		close(fd);
		c->rfd[0] = c->wfd = -1;
	}
	return last_err ? last_err : ECONNREFUSED;
}

/* The address of a UNIX socket: a path, or an abstract name (its first byte 0). */
static int fill_addr(struct sockaddr_storage *sa, socklen_t *len, const char *path, size_t n)
{
	struct sockaddr_un *u = (void *)sa;

	memset(sa, 0, sizeof(*sa));
	if (n >= sizeof(u->sun_path))
		return ENAMETOOLONG;
	u->sun_family = AF_UNIX;
	memcpy(u->sun_path, path, n);
	*len = n && !path[0] ? offsetof(struct sockaddr_un, sun_path) + n : sizeof(*u);
	return 0;
}

static void svc_connect(uint32_t id, struct rd *r)
{
	char *host;
	unsigned int kind, port;
	struct chan *c;
	size_t n = 0;
	int rc;

	if (r->left < 1)
		return;
	kind = r->p[0];
	r->p++;
	r->left--;
	host = rdstr_n(r, &n);
	port = rd32(r);
	/* The channel is there already when its socket was bound. */
	c = chan_find(id);
	if (!host || r->bad || (c && (c->kind != CH_SOCK || c->rfd[0] < 0 || c->ncand))) {
		free(host);
		return;
	}
	if (!c)
		c = chan_new(id, CH_SOCK);
	if (!c) {
		free(host);
		evt_i32(id, EV_CONNERR, EMFILE);
		return;
	}
	if (kind == 1) {
		rc = fill_addr(&c->cand[0], &c->candlen[0], host, n);
		c->ncand = rc ? 0 : 1;
	} else {
		struct addrinfo hints = { .ai_socktype = SOCK_STREAM, .ai_flags = AI_NUMERICSERV }, *res, *a;
		char ps[16];

		snprintf(ps, sizeof(ps), "%u", port);
		rc = getaddrinfo(host, ps, &hints, &res);
		if (rc) {
			free(host);
			evt_i32(id, EV_CONNERR, 1000 + (rc < 0 ? -rc : rc));
			chan_close_fds(c);
			chan_release(c);
			return;
		}
		for (a = res; a && c->ncand < NCAND; a = a->ai_next) {
			if (a->ai_addrlen > sizeof(c->cand[0]))
				continue;
			memcpy(&c->cand[c->ncand], a->ai_addr, a->ai_addrlen);
			c->candlen[c->ncand++] = a->ai_addrlen;
		}
		freeaddrinfo(res);
		rc = 0;
	}
	free(host);
	if (!rc)
		rc = connect_next(c, 0);
	if (rc) {
		evt_i32(id, EV_CONNERR, rc);
		chan_close_fds(c);
		chan_release(c);
	}
}

static void sock_connected(struct chan *c)
{
	unsigned char t[5 + 2 * (ADDR_MAX)];
	size_t n;

	c->connecting = 0;
	n = put_addrs(t, c->wfd, &c->cand[c->icand - 1]);
	evt(c->id, EV_CONNECTED, t, n);
}

/* A socket bound to a path (kind 1) or a host ("": any) and port: 0, an errno, or 1000 + getaddrinfo()'s. */
static int bind_socket(struct chan *c, int kind, const char *host, size_t n, unsigned int port, unsigned int flags)
{
	struct sockaddr_storage sa;
	socklen_t len = 0;
	int fd, err, one = 1, v6only = !!(flags & BIND_V6ONLY);

	memset(&sa, 0, sizeof(sa));
	if (kind == 1) {
		err = fill_addr(&sa, &len, host, n);
		if (err)
			return err;
	} else if (!host[0]) {
		/* Any address: IPv6 with IPv4 mapped if the kernel has IPv6, else IPv4. */
		struct sockaddr_in6 *a6 = (void *)&sa;

		a6->sin6_family = AF_INET6;
		a6->sin6_port = htons(port);
		len = sizeof(*a6);
	} else {
		struct addrinfo hints = { .ai_socktype = SOCK_STREAM, .ai_flags = AI_PASSIVE | AI_NUMERICSERV }, *res;
		char ps[16];
		int rc;

		snprintf(ps, sizeof(ps), "%u", port);
		rc = getaddrinfo(host, ps, &hints, &res);
		if (rc)
			return 1000 + (rc < 0 ? -rc : rc);
		memcpy(&sa, res->ai_addr, res->ai_addrlen);
		len = res->ai_addrlen;
		freeaddrinfo(res);
	}
	fd = socket(sa.ss_family, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
	if (fd < 0 && kind != 1 && !host[0]) {
		struct sockaddr_in *a4 = (void *)&sa;

		memset(&sa, 0, sizeof(sa));
		a4->sin_family = AF_INET;
		a4->sin_port = htons(port);
		len = sizeof(*a4);
		fd = socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
	}
	if (fd < 0)
		return errno;
	if (sa.ss_family == AF_INET6)
		setsockopt(fd, IPPROTO_IPV6, IPV6_V6ONLY, &v6only, sizeof(v6only));
	if (kind != 1)
		setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
	if (((flags & BIND_REUSEPORT) && setsockopt(fd, SOL_SOCKET, SO_REUSEPORT, &one, sizeof(one))) ||
	    bind(fd, (struct sockaddr *)&sa, len)) {
		err = errno;
		close(fd);
		return err;
	}
	if (kind == 1) {
		struct stat st;

		strcpy(c->name, host);
		if ((flags & (BIND_READABLE | BIND_WRITABLE)) && !stat(host, &st))
			chmod(host, (st.st_mode & 07777) | (flags & BIND_READABLE ? 0444 : 0) | (flags & BIND_WRITABLE ? 0222 : 0));
	}
	c->rfd[0] = fd;
	return 0;
}

static void svc_listen(uint32_t id, struct rd *r)
{
	char *host;
	size_t n = 0;
	unsigned int kind, port, backlog, flags;
	struct chan *c;
	unsigned char t[2 * ADDR_MAX];
	int err;

	if (r->left < 1)
		return;
	kind = r->p[0];
	r->p++;
	r->left--;
	host = rdstr_n(r, &n);
	port = rd32(r);
	backlog = rd32(r);
	flags = r->left ? rd32(r) : 0;
	if (!host || r->bad || chan_find(id)) {
		free(host);
		return;
	}
	c = chan_new(id, CH_LISTEN);
	err = c ? bind_socket(c, kind, host, n, port, flags) : EMFILE;
	free(host);
	if (!err && listen(c->rfd[0], backlog ? backlog : 511))
		err = errno;
	if (err) {
		evt_i32(id, EV_LISTENERR, err);
		if (c) {
			chan_close_fds(c);
			chan_release(c);
		}
		return;
	}
	/* (The remote address there is none of is not looked at.) */
	put_addrs(t, c->rfd[0], NULL);
	evt(id, EV_LISTENING, t, 6 + t[5]);
}

/* PAIR (FSREQ op 45): u32 channel -> i32 fd. A socket pair for a child's IPC: one end is the channel, the other a descriptor for SPAWN, closed by the host. */
static int op_pair(struct rd *r, struct buf *b)
{
	uint32_t id = rd32(r);
	struct chan *c;
	int sv[2];

	if (r->bad)
		return EINVAL;
	if (chan_find(id))
		return EEXIST;
	if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, sv))
		return errno;
	c = chan_new(id, CH_SOCK);
	if (!c) {
		close(sv[0]);
		close(sv[1]);
		return EMFILE;
	}
	fd_nonblock(sv[0]);
	c->rfd[0] = c->wfd = sv[0];
	c->ipc = 1;
	bput32(b, sv[1]);
	return 0;
}

/* The answer of the ops below: the socket's local and remote addresses. */
static int put_socket(struct chan *c, struct buf *b)
{
	unsigned char t[2 * ADDR_MAX];

	bput(b, t, put_addrs(t, c->rfd[0], NULL));
	return 0;
}

/* BIND (FSREQ op 46): u32 channel, u8 kind, str host or path, u32 port, u32 flags (BIND_*) -> local, remote. A socket that does not listen yet. */
static int op_bind(struct rd *r, struct buf *b)
{
	uint32_t id = rd32(r), port, flags;
	unsigned int kind;
	struct chan *c;
	char *host;
	size_t n = 0;
	int err;

	if (r->bad || r->left < 1)
		return EINVAL;
	kind = r->p[0];
	r->p++;
	r->left--;
	host = rdstr_n(r, &n);
	port = rd32(r);
	flags = rd32(r);
	c = host && !r->bad && !chan_find(id) ? chan_new(id, CH_SOCK) : NULL;
	if (!c) {
		free(host);
		return r->bad ? EINVAL : EMFILE;
	}
	err = bind_socket(c, kind, host, n, port, flags);
	free(host);
	if (err) {
		chan_release(c);
		return err;
	}
	return put_socket(c, b);
}

/* LISTEN (FSREQ op 47): u32 channel (of BIND, OPEN or a HANDLE event), u32 backlog -> local, remote. It accepts from now on. */
static int op_listen(struct rd *r, struct buf *b)
{
	struct chan *c = chan_find(rd32(r));
	uint32_t backlog = rd32(r);

	if (r->bad || !c || (c->kind != CH_SOCK && c->kind != CH_LISTEN) || c->rfd[0] < 0)
		return EBADF;
	if (listen(c->rfd[0], backlog ? backlog : 511))
		return errno;
	c->kind = CH_LISTEN;
	c->wfd = -1;
	return put_socket(c, b);
}

/* OPEN (FSREQ op 48): u32 channel, i32 fd, u8 whether it is an IPC channel -> local, remote. The stream socket `fd` becomes the channel's. */
static int op_open(struct rd *r, struct buf *b)
{
	uint32_t id = rd32(r);
	int fd = (int)rd32(r), type = 0;
	socklen_t l = sizeof(type);
	struct chan *c;

	if (r->bad || r->left < 1 || chan_find(id))
		return EINVAL;
	if (fd < 0 || fd == s || fd == sigfd || fd == jobfd[0] || fd == jobfd[1])
		return EBADF;
	for (int i = 0; i < nchans; i++)
		if (chans[i] && (chans[i]->rfd[0] == fd || chans[i]->wfd == fd))
			return EBADF;
	if (getsockopt(fd, SOL_SOCKET, SO_TYPE, &type, &l))
		return errno;
	if (type != SOCK_STREAM)
		return EINVAL;
	c = chan_new(id, CH_SOCK);
	if (!c)
		return EMFILE;
	fcntl(fd, F_SETFD, FD_CLOEXEC);
	fd_nonblock(fd);
	c->rfd[0] = c->wfd = fd;
	c->ipc = r->p[0];
	return put_socket(c, b);
}

/* DUPFD (FSREQ op 49): u32 channel -> i32 fd: a descriptor of its socket for SPAWN, closed by the host. */
static int op_dupfd(struct rd *r, struct buf *b)
{
	struct chan *c = chan_find(rd32(r));
	int fd;

	if (r->bad || !c || c->rfd[0] < 0)
		return EBADF;
	fd = fcntl(c->rfd[0], F_DUPFD_CLOEXEC, 3);
	if (fd < 0)
		return errno;
	bput32(b, fd);
	return 0;
}

/* CHANFD (FSREQ op 50): u32 channel, u8 stream -> i32 fd: this process's own descriptor of it, which stays the channel's. */
static int op_chanfd(struct rd *r, struct buf *b)
{
	struct chan *c = chan_find(rd32(r));
	int fd;

	if (r->bad || r->left < 1 || r->p[0] > 2 || !c)
		return EBADF;
	fd = c->rfd[r->p[0]] >= 0 ? c->rfd[r->p[0]] : r->p[0] == 0 ? c->wfd : -1;
	if (fd < 0)
		return EBADF;
	bput32(b, fd);
	return 0;
}

/*
 * SOCKOPT (FSREQ op 51; SVCREQ op 20 without an answer): u32 channel, u8
 * what, arguments -> i32 value. 1 keep-alive: u32 on, idle, interval
 * (seconds), count; 2 set the type of service: u32; 3 get it.
 */
static int sock_option(struct chan *c, struct rd *r, int *value)
{
	unsigned int what;
	int fd, v6, v, family = 0;
	socklen_t l = sizeof(family);

	if (r->left < 1)
		return EINVAL;
	what = r->p[0];
	r->p++;
	r->left--;
	fd = c->wfd >= 0 ? c->wfd : c->rfd[0];
	if (fd < 0)
		return EBADF;
	if (what == 1) {
		int on = rd32(r), idle = rd32(r), interval = rd32(r), count = rd32(r);

		if (r->bad)
			return EINVAL;
		if (setsockopt(fd, SOL_SOCKET, SO_KEEPALIVE, &on, sizeof(on)))
			return errno;
		if (on && ((idle && setsockopt(fd, IPPROTO_TCP, TCP_KEEPIDLE, &idle, sizeof(idle))) ||
			   (interval && setsockopt(fd, IPPROTO_TCP, TCP_KEEPINTVL, &interval, sizeof(interval))) ||
			   (count && setsockopt(fd, IPPROTO_TCP, TCP_KEEPCNT, &count, sizeof(count)))))
			return errno;
		return 0;
	}
	if (getsockopt(fd, SOL_SOCKET, SO_DOMAIN, &family, &l))
		return errno;
	v6 = family == AF_INET6;
	if (what == 2) {
		v = rd32(r);
		if (r->bad)
			return EINVAL;
		return setsockopt(fd, v6 ? IPPROTO_IPV6 : IPPROTO_IP, v6 ? IPV6_TCLASS : IP_TOS, &v, sizeof(v)) ? errno : 0;
	}
	l = sizeof(*value);
	if (what == 3)
		return getsockopt(fd, v6 ? IPPROTO_IPV6 : IPPROTO_IP, v6 ? IPV6_TCLASS : IP_TOS, value, &l) ? errno : 0;
	return EINVAL;
}

static int op_sockopt(struct rd *r, struct buf *b)
{
	struct chan *c = chan_find(rd32(r));
	int value = 0, e;

	if (r->bad || !c)
		return EBADF;
	e = sock_option(c, r, &value);
	if (!e)
		bput32(b, value);
	return e;
}

/* A socket another process sent: a channel of the guest's choosing, like an accepted connection's. */
static void handle_new(struct chan *from, int fd)
{
	unsigned char t[5 + 2 * ADDR_MAX];
	int type = 0, family;
	socklen_t l = sizeof(type);
	struct chan *c = NULL;
	uint32_t id = 0x80000000u | (++acc_id & 0x7fffffffu);

	/* Only sockets can be sent (libuv's rule too). */
	if (getsockopt(fd, SOL_SOCKET, SO_TYPE, &type, &l))
		type = 0;
	if (type == SOCK_STREAM)
		c = chan_new(id, CH_SOCK);
	else if (fd_type(fd, &family) == 2 && dgram_add(id, fd, family, &c))
		c = NULL;
	if (!c) {
		close(fd);
		return;
	}
	fd_nonblock(fd);
	c->rfd[0] = fd;
	if (type == SOCK_STREAM)
		c->wfd = fd;
	put32(t, c->id);
	t[4] = type;
	evt(from->id, EV_HANDLE, t, 5 + put_addrs(t + 5, fd, NULL));
}

#define HANDLES_MAX	4	/* Node sends one at a time */

/* recv(), and the sockets that come with it. */
static ssize_t recv_handles(struct chan *c, void *p, size_t len)
{
	union { struct cmsghdr h; char b[CMSG_SPACE(HANDLES_MAX * sizeof(int))]; } ctl;
	struct iovec v = { p, len };
	struct msghdr m = { .msg_iov = &v, .msg_iovlen = 1, .msg_control = &ctl, .msg_controllen = sizeof(ctl) };
	ssize_t n = recvmsg(c->rfd[0], &m, MSG_CMSG_CLOEXEC | MSG_DONTWAIT);

	for (struct cmsghdr *h = n < 0 ? NULL : CMSG_FIRSTHDR(&m); h; h = CMSG_NXTHDR(&m, h)) {
		int fds = (h->cmsg_len - CMSG_LEN(0)) / sizeof(int);

		if (h->cmsg_level != SOL_SOCKET || h->cmsg_type != SCM_RIGHTS)
			continue;
		for (int i = 0; i < fds; i++) {
			int fd;

			memcpy(&fd, CMSG_DATA(h) + i * sizeof(int), sizeof(int));
			handle_new(c, fd);
		}
	}
	return n;
}

/* send() with a socket. */
static ssize_t send_handle(int to, const void *p, size_t len, int fd)
{
	union { struct cmsghdr h; char b[CMSG_SPACE(sizeof(int))]; } ctl = { 0 };
	struct iovec v = { (void *)p, len };
	struct msghdr m = { .msg_iov = &v, .msg_iovlen = 1, .msg_control = &ctl, .msg_controllen = sizeof(ctl) };

	ctl.h.cmsg_level = SOL_SOCKET;
	ctl.h.cmsg_type = SCM_RIGHTS;
	ctl.h.cmsg_len = CMSG_LEN(sizeof(int));
	memcpy(CMSG_DATA(&ctl.h), &fd, sizeof(int));
	return sendmsg(to, &m, MSG_NOSIGNAL | MSG_DONTWAIT);
}

static void do_accept(struct chan *l)
{
	for (;;) {
		struct sockaddr_storage peer;
		socklen_t pl = sizeof(peer);
		struct chan *c;
		int fd = accept4(l->rfd[0], (struct sockaddr *)&peer, &pl, SOCK_NONBLOCK | SOCK_CLOEXEC);
		unsigned char t[4 + 2 * (ADDR_MAX)];
		size_t n;

		if (fd < 0)
			return;
		c = chan_new(0x80000000u | (++acc_id & 0x7fffffffu), CH_SOCK);
		if (!c) {
			close(fd);
			return;
		}
		if (peer.ss_family != AF_UNIX) {
			int one = 1;

			setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
		}
		c->rfd[0] = c->wfd = fd;
		/* ACCEPTED: the listener's channel is the event's, the new one is in the payload */
		put32(t, c->id);
		n = put_addrs(t + 4, fd, &peer);
		evt(l->id, EV_ACCEPTED, t, 4 + n);
	}
}

/* Write what the fd takes; the host is told how much. */
static void chan_flush_w(struct chan *c)
{
	size_t done = 0;

	while (c->wfd >= 0 && c->woff < c->wlen) {
		int with = c->sfd >= 0 && c->woff == c->sat;
		size_t end = c->sfd >= 0 && !with ? c->sat : c->wlen;
		ssize_t n = with ? send_handle(c->wfd, c->wq + c->woff, end - c->woff, c->sfd)
				 : send(c->wfd, c->wq + c->woff, end - c->woff, MSG_NOSIGNAL | MSG_DONTWAIT);

		if (n > 0) {
			if (with) {
				close(c->sfd);
				c->sfd = -1;
			}
			c->woff += n;
			done += n;
			continue;
		}
		if (n < 0 && (errno == EAGAIN || errno == EINTR))
			break;
		/* The stream is broken: the rest is dropped (and acknowledged, so the host does not wait for it). */
		done += c->wlen - c->woff;
		c->woff = c->wlen;
		if (c->sfd >= 0)
			close(c->sfd);
		c->sfd = -1;
		evt_werr(c->id, n < 0 ? errno : EPIPE);
		c->weof = 0;
	}
	if (c->woff >= c->wlen) {
		c->woff = c->wlen = 0;
		if (c->weof && c->wfd >= 0) {
			shutdown(c->wfd, SHUT_WR);
			c->weof = 0;
		}
	}
	if (done) {
		unsigned char t[4];

		put32(t, done);
		evt(c->id, EV_WACK, t, 4);
	}
}

static void svc_write(struct chan *c, struct rd *r)
{
	size_t n;

	if (r->left < 1 || c->wfd < 0) {
		if (r->left > 1) {
			unsigned char t[4];

			put32(t, r->left - 1);
			evt(c->id, EV_WACK, t, 4);
			evt_werr(c->id, EPIPE);
		}
		return;
	}
	r->p++;
	r->left--;
	n = r->left;
	if (!n)
		return;
	if (c->woff == c->wlen)
		c->woff = c->wlen = 0;
	c->wq = realloc(c->wq, c->wlen + n);
	if (!c->wq)
		die(126, "out of memory");
	memcpy(c->wq + c->wlen, r->p, n);
	c->wlen += n;
	chan_flush_w(c);
}

static void svc_request(const unsigned char *f, size_t len)
{
	struct rd r = { f + 5, len >= 5 ? len - 5 : 0, 0 };
	struct chan *c;
	uint32_t id;
	unsigned int op;

	if (len < 5)
		return;
	id = f[0] | f[1] << 8 | f[2] << 16 | (uint32_t)f[3] << 24;
	op = f[4];
	switch (op) {
	case 2:
		svc_connect(id, &r);
		return;
	case 3:
		svc_listen(id, &r);
		return;
	case 10:	/* SEND: may be the first of its channel */
		svc_dgsend(id, &r);
		return;
	}
	c = chan_find(id);
	if (!c)
		return;
	switch (op) {
	case 4:		/* WRITE */
		svc_write(c, &r);
		break;
	case 15: {	/* WRITEFD */
		struct chan *o = chan_find(rd32(&r));

		if (r.left < 2)
			break;
		if (c->woff == c->wlen)
			c->woff = c->wlen = 0;
		if (o && o->rfd[0] >= 0 && c->wfd >= 0 && c->sfd < 0) {
			c->sfd = fcntl(o->rfd[0], F_DUPFD_CLOEXEC, 3);
			c->sat = c->wlen;
		}
		svc_write(c, &r);
		break;
	}
	case 16:	/* RDSTOP */
		if (r.left && r.p[0] < 3)
			c->credit[r.p[0]] = 0;
		break;
	case 5:		/* WEOF */
		if (c->wfd >= 0) {
			c->weof = 1;
			chan_flush_w(c);
		}
		break;
	case 6: {	/* READ */
		unsigned int st;
		uint32_t n;

		if (r.left < 1)
			break;
		st = r.p[0];
		r.p++;
		r.left--;
		n = rd32(&r);
		if (r.bad || st > 2)
			break;
		c->credit[st] = c->credit[st] + n > CREDIT_MAX ? CREDIT_MAX : c->credit[st] + n;
		break;
	}
	case 11: {	/* RECV */
		uint32_t n = rd32(&r);

		if (!r.bad && c->dg)
			c->dg->credit = c->dg->credit + n > CREDIT_MAX ? CREDIT_MAX : c->dg->credit + n;
		break;
	}
	case 20: {	/* SETOPT */
		int value;

		sock_option(c, &r, &value);
		break;
	}
	case 21: {	/* RESET */
		struct linger l = { 1, 0 };

		if (c->kind != CH_SOCK)
			break;
		if (c->rfd[0] >= 0)
			setsockopt(c->rfd[0], SOL_SOCKET, SO_LINGER, &l, sizeof(l));
		chan_close_fds(c);
		chan_release(c);
		break;
	}
	case 8:		/* FREE */
		if (c->kind == CH_SOCK && !c->connecting && c->wfd >= 0 && c->woff < c->wlen) {
			/* As a kernel's own buffer: what was written still goes out. */
			c->drain = 1;
			c->credit[0] = 0;
			break;
		}
		chan_close_fds(c);
		c->freed = 1;
		if (c->kind == CH_SIGNAL)
			signals_update();
		if (c->pid <= 0 || c->exited)
			chan_release(c);
		break;
	case 9: {	/* CLOSERD */
		unsigned int st;

		if (r.left < 1)
			break;
		st = r.p[0];
		if (st > 2 || c->rfd[st] < 0)
			break;
		if (c->rfd[st] == c->wfd) {
			shutdown(c->rfd[st], SHUT_RD);
		} else {
			close(c->rfd[st]);
			c->rfd[st] = -1;
		}
		c->reof[st] = 1;
		break;
	}
	}
}

/* One pass over the channels' fds after poll(): `p` has the entries chan_poll() filled in. */
/* What inotify saw, one SVCEVT each: u8 change (else a name came or went), the name. */
static void watch_read(struct chan *c)
{
	static char buf[16384] __attribute__((aligned(__alignof__(struct inotify_event))));
	ssize_t n = read(c->rfd[0], buf, sizeof(buf));

	for (ssize_t at = 0; at + (ssize_t)sizeof(struct inotify_event) <= n;) {
		const struct inotify_event *e = (const void *)(buf + at);
		const char *name = e->len ? e->name : c->name;
		unsigned char out[1 + NAME_MAX + 1];
		size_t len = strlen(name);

		at += sizeof(*e) + e->len;
		if (!(e->mask & (WATCH_CHANGE | WATCH_RENAME)) || len > NAME_MAX)
			continue;
		out[0] = !(e->mask & WATCH_RENAME);
		memcpy(out + 1, name, len);
		evt(c->id, EV_WATCHED, out, 1 + len);
	}
}

struct pe { struct chan *c; int role; };	/* role: 0..2 read stream, 3 write, 4 connect, 5 accept, 6 watch, 7 datagrams */

static int chan_poll(struct pollfd *p, struct pe *pe)
{
	int n = 0;

	for (int i = 0; i < nchans; i++) {
		struct chan *c = chans[i];

		if (!c || c->freed)
			continue;
		if (c->kind == CH_WATCH) {
			if (c->rfd[0] >= 0 && BACKLOG() <= BACKLOG_MAX) {
				p[n] = (struct pollfd){ .fd = c->rfd[0], .events = POLLIN };
				pe[n++] = (struct pe){ c, 6 };
			}
			continue;
		}
		if (c->kind == CH_DGRAM) {
			int ev = (c->dg->credit > 0 && BACKLOG() <= BACKLOG_MAX ? POLLIN : 0) | (c->dg->out ? POLLOUT : 0);

			if (c->rfd[0] >= 0 && ev) {
				p[n] = (struct pollfd){ .fd = c->rfd[0], .events = ev };
				pe[n++] = (struct pe){ c, 7 };
			}
			continue;
		}
		if (c->kind == CH_LISTEN) {
			if (c->rfd[0] >= 0) {
				p[n] = (struct pollfd){ .fd = c->rfd[0], .events = POLLIN };
				pe[n++] = (struct pe){ c, 5 };
			}
			continue;
		}
		if (c->connecting) {
			p[n] = (struct pollfd){ .fd = c->wfd, .events = POLLOUT };
			pe[n++] = (struct pe){ c, 4 };
			continue;
		}
		for (int st = 0; st < 3; st++) {
			if (c->rfd[st] < 0 || c->reof[st] || !c->credit[st] || BACKLOG() > BACKLOG_MAX)
				continue;
			p[n] = (struct pollfd){ .fd = c->rfd[st], .events = POLLIN };
			pe[n++] = (struct pe){ c, st };
		}
		if (c->wfd >= 0 && c->woff < c->wlen) {
			p[n] = (struct pollfd){ .fd = c->wfd, .events = POLLOUT };
			pe[n++] = (struct pe){ c, 3 };
		}
	}
	return n;
}

static void chan_ready(struct pollfd *p, struct pe *pe, int n)
{
	static unsigned char buf[6 + READ_MAX];

	for (int i = 0; i < n; i++) {
		struct chan *c = pe[i].c;
		int role = pe[i].role;

		if (!p[i].revents || c->freed)
			continue;
		if (role == 6) {
			watch_read(c);
		} else if (role == 7) {
			if (c->dg->out)
				dgram_flush(c);
			dgram_read(c);
		} else if (role == 5) {
			do_accept(c);
		} else if (role == 4) {
			int err = 0;
			socklen_t l = sizeof(err);

			getsockopt(c->wfd, SOL_SOCKET, SO_ERROR, &err, &l);
			if (!err && (p[i].revents & POLLERR))
				err = ECONNREFUSED;
			if (!err) {
				sock_connected(c);
			} else {
				close(c->wfd);
				c->rfd[0] = c->wfd = -1;
				c->connecting = 0;
				err = connect_next(c, err);
				if (err) {
					evt_i32(c->id, EV_CONNERR, err);
					chan_close_fds(c);
					chan_release(c);
				}
			}
		} else if (role == 3) {
			chan_flush_w(c);
			if (c->drain && c->woff >= c->wlen) {
				chan_close_fds(c);
				chan_release(c);
			}
		} else {
			size_t want = c->credit[role] > READ_MAX ? READ_MAX : c->credit[role];
			ssize_t n2;

			n2 = c->ipc ? recv_handles(c, buf + 6, want) : recv(c->rfd[role], buf + 6, want, MSG_DONTWAIT);
			if (n2 > 0) {
				c->credit[role] -= n2;
				put32(buf, c->id);
				buf[4] = EV_DATA;
				buf[5] = role;
				eq_put(T_SVCEVT, buf, 6 + n2, NULL, 0);
			} else if (n2 == 0) {
				stream_end(c, role, 0);
			} else if (errno != EAGAIN && errno != EINTR) {
				stream_end(c, role, errno);
			}
		}
	}
}

static char **cmd_argv;		/* NAME and its arguments */

/* EXEC: the guest's own NAME, past the links of the host's commands. */
static void __attribute__((noreturn)) exec_next(void)
{
	const char *p = getenv("PATH");
	char path[PATH_MAX];
	int err = ENOENT;

	signal(SIGPIPE, SIG_DFL);
	signal(SIGXFSZ, SIG_DFL);
	if (!p)
		p = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
	for (;;) {
		size_t len = strcspn(p, ":");
		int n = snprintf(path, sizeof(path), "%.*s/%s", len ? (int)len : 1, len ? p : ".", name);

		if (n > 0 && n < (int)sizeof(path) && !is_link(path)) {
			execv(path, cmd_argv);
			if (errno != ENOENT && errno != ENOTDIR)
				err = errno;
		}
		if (!p[len])
			break;
		p += len + 1;
	}
	if (err == ENOENT)
		die(127, "not found in the guest");
	die(126, "cannot run the guest's own: %s", strerror(err));
}

/* Handles the whole frames in `in`. */
static void handle_input(void)
{
	size_t off = 0;

	while (ilen - off >= HDR) {
		const unsigned char *f = in + off;
		size_t len = f[2] | f[3] << 8;

		if (ilen - off < HDR + len)
			break;
		off += HDR + len;
		/* What follows may block or end this process: the answers go first. */
		if (f[0] != T_FSREQ)
			flush_out();
		switch (f[0]) {
		case T_DATA:
			write_all(1, f + HDR, len);
			break;
		case T_STDERR:
			write_all(2, f + HDR, len);
			break;
		case T_EXEC:
			exec_next();
		case T_FSREQ:
			fs_request(f + HDR, len);
			break;
		case T_SVCREQ:
			svc_request(f + HDR, len);
			break;
		case T_STDIN:
			if (in_eof)
				resend_eof = 1;
			else
				want_stdin = 1;
			break;
		case T_EXIT:
			if (len >= 2 && f[HDR] == 1)
				die_by(f + HDR + 2, len - 2);
			tty_restore();
			_exit(len >= 2 ? f[HDR + 1] : 0);
		case T_ERROR:
			die(127, "%.*s", (int)len, f + HDR);
		default:
			if (f[1] & F_CRITICAL)
				die(126, "unknown frame type %u from the host", f[0]);
		}
	}
	flush_out();
	memmove(in, in + off, ilen - off);
	ilen -= off;
}

/* What a descriptor is, as libuv guesses it (START's ttys). */
static unsigned int fd_kind(int fd)
{
	struct sockaddr_storage a;
	socklen_t l = sizeof(a);
	int type = 0;
	struct stat st;

	if (fstat(fd, &st) || S_ISREG(st.st_mode) || S_ISCHR(st.st_mode))
		return 1;
	if (S_ISFIFO(st.st_mode))
		return 2;
	if (!S_ISSOCK(st.st_mode) || getsockname(fd, (struct sockaddr *)&a, &l))
		return 4;
	l = sizeof(type);
	if (getsockopt(fd, SOL_SOCKET, SO_TYPE, &type, &l) || type != SOCK_STREAM)
		return 4;
	return a.ss_family == AF_UNIX ? 2 : a.ss_family == AF_INET || a.ss_family == AF_INET6 ? 3 : 4;
}

static const char *argv0;	/* as the caller gave it, before it became NAME */

static int run(int argc, char **argv)
{
	unsigned char start[20 + 4096];
	struct winsize ws = { 0 };
	unsigned int ttys = 0;
	int fd;
	size_t cwdlen;

	cmd_argv = argv;
	fd = kw_connect(VMADDR_CID_HOST, KWCMD_PORT);
	/* Above 0-2, also where the caller closed one of them. */
	if (fd >= 0 && fd < 3) {
		s = fcntl(fd, F_DUPFD_CLOEXEC, 3);
		close(fd);
	} else {
		s = fd;
	}
	if (s < 0)
		die(127, "the host does not provide this command (kwcmd: %s)", strerror(errno));
	fcntl(s, F_SETFL, fcntl(s, F_GETFL) | O_NONBLOCK);

	for (int i = 0; i < argc; i++) {
		size_t len = strlen(argv[i]);

		if (len > MAX_PAYLOAD)
			die(126, "argument %d is longer than %d bytes", i, MAX_PAYLOAD);
		send_frame(T_ARG, argv[i], len);
	}
	if (argv0 && strcmp(argv0, argv[0]) && strlen(argv0) <= MAX_PAYLOAD)
		send_frame(T_ARG0, argv0, strlen(argv0));
	for (char **e = environ; e && *e; e++) {
		size_t len = strlen(*e);

		if (len <= MAX_PAYLOAD)
			send_frame(T_ENV, *e, len);
	}
	for (int i = 0; i < 3; i++)
		if (isatty(i))
			ttys |= 1 << i;
	for (int i = 0; i < 3; i++)
		ttys |= fd_kind(i) << (3 + 3 * i);
	if (ioctl(1, TIOCGWINSZ, &ws) && ioctl(2, TIOCGWINSZ, &ws) && ioctl(0, TIOCGWINSZ, &ws))
		memset(&ws, 0, sizeof(ws));
	put16(start, KWCMD_VERSION);
	put16(start + 2, ttys);
	put16(start + 4, ws.ws_row);
	put16(start + 6, ws.ws_col);
	put32(start + 8, getpid());
	put32(start + 12, getuid());
	put32(start + 16, getgid());
	if (!getcwd((char *)start + 20, sizeof(start) - 20))
		strcpy((char *)start + 20, "/");
	cwdlen = strlen((char *)start + 20);
	send_frame(T_START, start, 20 + cwdlen);

	sigprocmask(SIG_SETMASK, NULL, &base_mask);
	par_mask = base_mask;
	for (;;) {
		/* stdin is read once per STDIN, so the host's reading paces it. */
		static struct pollfd p[4 + 3 * MAXCH];
		static struct pe pe[3 * MAXCH];
		int nc, ready;

		/* STDIN after the end: EOF again. */
		if (resend_eof && BACKLOG() < 65536) {
			resend_eof = 0;
			queue(T_EOF, 0);
		}
		p[0] = (struct pollfd){ .fd = s, .events = POLLIN | (BACKLOG() ? POLLOUT : 0) };
		p[1] = (struct pollfd){ .fd = want_stdin && !in_eof && BACKLOG() < 65536 ? 0 : -1, .events = POLLIN };
		p[2] = (struct pollfd){ .fd = sigfd, .events = POLLIN };
		p[3] = (struct pollfd){ .fd = jobfd[0], .events = POLLIN };
		nc = chan_poll(p + 4, pe);
		ready = looking ? area_look(p, 4 + nc) : 0;
		if (!ready)
			ready = poll(p, 4 + nc, -1);
		if (ready < 0) {
			if (errno == EINTR)
				continue;
			lost();
		}
		if (p[0].revents & POLLOUT)
			flush_out();
		if (p[1].revents && BACKLOG() < 65536) {
			ssize_t n = read(0, out + HDR, IN_MAX);

			if (n > 0) {
				want_stdin = 0;
				queue(T_DATA, n);
			} else if (n == 0 || (errno != EAGAIN && errno != EINTR)) {
				in_eof = 1;
				queue(T_EOF, 0);
			}
		}
		/* Before the children are reaped: what one wrote, and its streams' ends, come before its exit (as with libuv). */
		chan_ready(p + 4, pe, nc);
		if (p[3].revents)
			jobs_done();
		if (p[2].revents) {
			struct signalfd_siginfo si;

			while (read(sigfd, &si, sizeof(si)) == sizeof(si)) {
				struct winsize w;

				if (si.ssi_signo == SIGWINCH && (!ioctl(1, TIOCGWINSZ, &w) || !ioctl(0, TIOCGWINSZ, &w))) {
					unsigned char d[4];

					put16(d, w.ws_row);
					put16(d + 2, w.ws_col);
					evt(0, 13, d, 4);
				}
				for (int i = 0; i < nchans; i++) {
					unsigned char d[2] = { 0, si.ssi_signo };

					if (chans[i] && chans[i]->kind == CH_SIGNAL && (uint32_t)chans[i]->signo == si.ssi_signo)
						evt(chans[i]->id, EV_DATA, d, 2);
				}
			}
			reap_children();
		}
		if (p[0].revents & (POLLIN | POLLHUP | POLLERR)) {
			ssize_t n = recv(s, in + ilen, sizeof(in) - ilen, 0);

			if (n == 0 || (n < 0 && errno != EAGAIN && errno != EINTR))
				lost();	/* EXIT comes before the host's close */
			if (n > 0) {
				ilen += n;
				handle_input();
			}
		}
		flush_out();
		if (look_due && !BACKLOG())
			area_start();
	}
}

/* Whether /run/kw/bin has a link of this name. */
static int is_command(const char *n)
{
	char path[sizeof(KWCMD_DIR) + 1 + 256];

	return valid_name(n) && snprintf(path, sizeof(path), "%s/%s", KWCMD_DIR, n) < (int)sizeof(path) && is_link(path);
}

/*
 * The command where argv[0] names none: a caller may give any argv[0], and
 * may have come through a link of its own to /run/kw/bin/NAME. The path that
 * was executed is followed one link at a time until a name is a command's.
 * NULL: none is.
 */
static char *command_run(void)
{
	static char path[PATH_MAX];
	const char *p = (const char *)getauxval(AT_EXECFN);

	if (!p || strlen(p) >= sizeof(path))
		return NULL;
	strcpy(path, p);
	for (int i = 0; i < 40; i++) {
		char to[PATH_MAX];
		char *base = strrchr(path, '/');
		ssize_t n;

		base = base ? base + 1 : path;
		if (is_command(base))
			return base;
		n = readlink(path, to, sizeof(to) - 1);
		if (n <= 0)
			return NULL;
		to[n] = 0;
		if (to[0] == '/')
			base = path;
		if ((size_t)(base - path) + n >= sizeof(path))
			return NULL;
		strcpy(base, to);
	}
	return NULL;
}

int main(int argc, char **argv)
{
	const char *base = argc ? strrchr(argv[0], '/') : NULL;

	/* The arguments lie one after the other: their room is the title's, and what reads them has copies. */
	if (argc) {
		title_at = argv[0];
		title_max = argv[argc - 1] + strlen(argv[argc - 1]) + 1 - argv[0];
		for (int i = 0; i < argc; i++) {
			char *copy = strdup(argv[i]);

			if (!copy) {
				title_max = 0;
				break;
			}
			argv[i] = copy;
		}
		base = strrchr(argv[0], '/');
	}
	base = base ? base + 1 : argc ? argv[0] : "kwcmd";
	if (strcmp(base, "kwcmd")) {
		/* Through a link: the command is the name this was called by, or the link's. */
		char *cmd = is_command(base) ? NULL : command_run();

		argv0 = argv[0];
		name = argv[0] = cmd ? cmd : (char *)base;
		return run(argc, argv);
	}
	if (argc >= 2 && !strcmp(argv[1], "sync"))
		return do_sync(argc - 2, argv + 2);
	if (argc >= 3 && !strcmp(argv[1], "run")) {
		name = argv[2];
		prctl(PR_SET_NAME, name);
		return run(argc - 2, argv + 2);
	}
	fprintf(stderr, "usage: kwbox cmd run NAME [ARG...]\n       kwbox cmd sync [NAME...]\n");
	return 2;
}
