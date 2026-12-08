// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A TLS client for the guest, for node programs on a browser's engine,
// which has no TLS for a byte stream of its own:
//
//   kwtls HOST PORT SERVERNAME verify|insecure [CAFILE]
//
// It connects, shakes hands and checks the certificate against CAFILE, else
// the guest's CA store (Zig's std.crypto.tls), then writes "OK\n" on stderr and carries
// stdin to the server and the server's data to stdout. End of stdin sends
// close_notify. A failure is one line "ERR <name>" on stderr, exit 1.

const std = @import("std");
const Io = std.Io;
const tls = std.crypto.tls;
const Certificate = std.crypto.Certificate;

const buffer_len = tls.Client.min_buffer_len;
var socket_in: [buffer_len]u8 = undefined;
var socket_out: [buffer_len]u8 = undefined;
var plain_in: [buffer_len]u8 = undefined;
var plain_out: [buffer_len]u8 = undefined;

fn say(io: Io, comptime fmt: []const u8, args: anytype) void {
    var buf: [256]u8 = undefined;
    const line = std.fmt.bufPrint(&buf, fmt, args) catch return;
    Io.File.stderr().writeStreamingAll(io, line) catch {};
}

fn fail(io: Io, err: anyerror) noreturn {
    say(io, "ERR {s}\n", .{@errorName(err)});
    std.process.exit(1);
}

/// stdin to the server, until its end.
fn upload(io: Io, client: *tls.Client, stream_writer: *Io.net.Stream.Writer) void {
    var buf: [16 * 1024]u8 = undefined;
    while (true) {
        const n = std.posix.read(0, &buf) catch break;
        if (n == 0) break;
        client.writer.writeAll(buf[0..n]) catch |e| fail(io, e);
        client.writer.flush() catch |e| fail(io, e);
        stream_writer.interface.flush() catch |e| fail(io, e);
    }
    client.end() catch {};
    stream_writer.interface.flush() catch {};
}

pub fn main(init: std.process.Init) void {
    const io = init.io;
    run(init) catch |e| fail(io, e);
}

fn run(init: std.process.Init) !void {
    const io = init.io;
    const gpa = init.gpa;
    const args = try init.minimal.args.toSlice(init.arena.allocator());
    if (args.len != 5 and args.len != 6) return error.Usage;
    const host = args[1];
    const port = try std.fmt.parseInt(u16, args[2], 10);
    const server_name = args[3];
    const verify = !std.mem.eql(u8, args[4], "insecure");

    const stream = if (Io.net.IpAddress.parse(host, port)) |address|
        try address.connect(io, .{ .mode = .stream })
    else |_|
        try (try Io.net.HostName.init(host)).connect(io, port, .{ .mode = .stream });

    var stream_reader = stream.reader(io, &socket_in);
    var stream_writer = stream.writer(io, &socket_out);

    var bundle: Certificate.Bundle = .empty;
    var lock: Io.RwLock = .init;
    const now = Io.Clock.real.now(io);
    if (verify) {
        if (args.len == 6) try bundle.addCertsFromFilePathAbsolute(gpa, io, now, args[5]) else try bundle.rescan(gpa, io, now);
    }

    var entropy: [tls.Client.Options.entropy_len]u8 = undefined;
    io.random(&entropy);

    var client = try tls.Client.init(&stream_reader.interface, &stream_writer.interface, .{
        .host = if (verify) .{ .explicit = server_name } else .no_verification,
        .ca = if (verify) .{ .bundle = .{ .gpa = gpa, .io = io, .lock = &lock, .bundle = &bundle } } else .no_verification,
        .write_buffer = &plain_out,
        .read_buffer = &plain_in,
        .entropy = &entropy,
        .realtime_now = now,
        // HTTP says where a body ends; many servers close without close_notify.
        .allow_truncation_attacks = true,
    });
    try stream_writer.interface.flush();
    say(io, "OK\n", .{});

    const thread = try std.Thread.spawn(.{}, upload, .{ io, &client, &stream_writer });
    thread.detach();

    const out = Io.File.stdout();
    while (true) {
        client.reader.fillMore() catch |e| switch (e) {
            error.EndOfStream => break,
            else => return client.read_err orelse e,
        };
        const data = client.reader.buffered();
        try out.writeStreamingAll(io, data);
        client.reader.toss(data.len);
    }
    // The upload may still be blocked on stdin: leave it.
    std.process.exit(0);
}
