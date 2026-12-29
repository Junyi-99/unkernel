// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// internalBinding("messaging") in JavaScript, for lib/internal/worker/io.js:
// what Node's node_messaging.cc does, on V8's format as serdes.ts writes it.
// A message is serialized when it is posted and read when it is received, so
// a port can be closed, moved or read (receiveMessageOnPort) like Node's.
//
// The two ports of a channel are queues in one thread until one of them is
// sent to another: then a MessageChannel of the browser joins them, whose
// messages (Wire) the browser clones. Those reach a thread only between its
// turns, but a program may wait for a worker with Atomics.wait() and then
// read the answer from the port: each message that is only bytes, buffers it
// transfers included, is also in a ring of shared memory, which
// receiveMessageOnPort() looks into. A big one is behind the ring instead,
// if there is none already.

import { AsyncWrap } from "./asyncwrap.ts";
import type { Loop } from "./loop.ts";
import { serdesBinding } from "./serdes.ts";

type HostPort = globalThis.MessagePort;
const { MessageChannel: HostChannel, MessagePort: HostPortClass, BroadcastChannel: HostBroadcast, structuredClone: hostClone } = globalThis;

/** An object in a message that is more than its properties. */
type Special =
	| { is: "port"; data: PortData }
	/** Of lib/'s classes (js_transferable.js): "module:Class"; its data is at the end of the message. */
	| { is: "js"; info: string }
	/** Of C++. In one thread both sides have it, as Node's have what is under it. */
	| { is: "native"; object: object; type: string }
	| { is: "host-port"; port: HostPort };
interface Message { bytes: Uint8Array; buffers: ArrayBuffer[]; shared: SharedArrayBuffer[]; modules: WebAssembly.Module[]; specials: Special[] }

type WireSpecial = { is: "port"; port: WirePort } | { is: "js"; info: string } | { is: "native"; type: string; data: unknown } | { is: "host-port"; port: HostPort };
interface WireMessage extends Omit<Message, "specials"> { specials: WireSpecial[] }
/** A port on its way to another thread. `next`: the number of the next message from the other end, `sent`: of those to it. */
interface WirePort { port?: HostPort; ring?: SharedArrayBuffer; side: 0 | 1; next: number; sent: number; queue: (WireMessage | null)[] }
interface Posted { n: number; m: WireMessage | null }

/**
 * One end's messages to the other: `[written, read, waited]`, the first two counted in bytes and never wrapping, and
 * the bytes. `waited`: the other end has asked for messages by receiveMessageOnPort(). Behind the two is room for one
 * message that is too big for them; the fourth number of the first tells that it is taken. The fifth: the thread that
 * has this end.
 */
const RING = 1 << 18, HEAD = 32, RINGS = 2 * (HEAD + RING);
/** How big that one may be: more where somebody may be waiting for it, as it is copied and the memory stays. */
const BIG = 1 << 20, BIGGEST = 1 << 26;

class PortData {
	queue: (Message | null)[] = [];
	owner: Owner | undefined;
	/** The other end, in this thread. */
	sibling: PortData | undefined;
	/** Or in another. */
	remote: { port: HostPort; ring: SharedArrayBuffer; side: 0 | 1; next: number; sent: number } | undefined;
	/** Or those of a BroadcastChannel's name. */
	group: Group | undefined;
}
interface Owner { wake(): void }
interface Group { name: string; ports: Set<PortData>; host: globalThis.BroadcastChannel }

export interface MessagingDeps {
	require(id: string): any;
	internalBinding(name: string): any;
	types: Record<string, (v: unknown) => boolean>;
	loop: Loop;
	/** The class of an object of C++ (native/glue.ts). */
	nativeType(o: object): string | undefined;
	/** The exports of lib/internal/per_context. */
	perContext: { emitMessage(this: unknown, data: unknown, ports: unknown, type: string): void; DOMException: any };
	emitWarning(text: string): void;
	/** Of the program: names are its own. */
	scope(): string;
}

/** For the parts of the platform that start threads (platform.ts). */
export interface Messaging {
	binding: Record<string, unknown>;
	/** A port of a channel whose other end is `port`, in another thread. */
	fromHost(port: HostPort, ring: SharedArrayBuffer, side: 0 | 1): any;
	newRing(): SharedArrayBuffer;
	/** That end is a thread's from now on. */
	hold(ring: SharedArrayBuffer, side: 0 | 1, thread: number): void;
	/** A thread is over: the ports whose other end it had are closed, which a browser does not tell. */
	gone(thread: number): void;
}

export function createMessaging(d: MessagingDeps): Messaging {
	const { Serializer, Deserializer } = serdesBinding(d.types, (b) => b) as { Serializer: any; Deserializer: any };
	const symbols = d.internalBinding("symbols"), { privateSymbols, constants } = d.internalBinding("util");
	const { transfer_mode_private_symbol: kMode, untransferable_object_private_symbol: kUntransferable } = privateSymbols;
	const { kTransferable, kCloneable } = constants;
	const cloneError = (message: string) => new d.perContext.DOMException(message, "DataCloneError");
	const plain = (code: string, message: string) => Object.assign(new TypeError(message), { code });
	const UNSUPPORTED = "Cannot clone object of unsupported type.", UNTRANSFERABLE = "Found invalid value in transferList.", NO_TRANSFER = "Cannot transfer object of unsupported type.";

	// -- Objects of C++, for another thread: what makes the same.
	const keys = () => d.require("internal/crypto/keys");
	const KEY_CLASSES: Record<string, string> = { secret: "SecretKeyObject", public: "PublicKeyObject", private: "PrivateKeyObject" };
	const keySlots = (o: object): [type: unknown, extractable: boolean, algorithm: object, usages: number, handle: object, secondary?: object, seed?: Uint8Array] => d.internalBinding("crypto").getCryptoKeySlots(o);
	/** `copy`: for the same thread, where it is another object of JavaScript with the same of C++ in it. */
	const NATIVE: Record<string, { out(o: any): unknown; in(data: any): object; copy?(o: any): object }> = {
		KeyObject: {
			out: (o) => ({ kind: keys().getKeyObjectType(o), handle: NATIVE.KeyObjectHandle!.out(keys().getKeyObjectHandle(o)) }),
			in: ({ kind, handle }) => new (keys()[KEY_CLASSES[kind]!])(NATIVE.KeyObjectHandle!.in(handle)),
			copy: (o) => new (keys()[KEY_CLASSES[keys().getKeyObjectType(o)]!])(keys().getKeyObjectHandle(o)),
		},
		CryptoKey: {
			out(o) {
				const [, extractable, algorithm, usages, handle, secondary, seed] = keySlots(o), { out } = NATIVE.KeyObjectHandle!;
				return [out(handle), algorithm, usages, extractable, secondary && out(secondary), seed];
			},
			in([handle, algorithm, usages, extractable, secondary, seed]) {
				const make = NATIVE.KeyObjectHandle!.in;
				return new (keys().InternalCryptoKey)(make(handle), algorithm, usages, extractable, secondary && make(secondary), seed);
			},
			copy(o) {
				const [, extractable, algorithm, usages, handle, secondary, seed] = keySlots(o);
				return new (keys().InternalCryptoKey)(handle, hostClone(algorithm), usages, extractable, secondary, seed);
			},
		},
		Blob: {
			out(o) {
				const parts: ArrayBuffer[] = [], reader = o.getReader();
				for (let more = true; more; )
					reader.pull((status: number, buffer?: ArrayBuffer) => {
						if (buffer) parts.push(buffer);
						if (status !== 1) more = false;
					});
				return parts;
			},
			in: (parts: ArrayBuffer[]) => d.internalBinding("blob").createBlob(parts, parts.reduce((n, p) => n + p.byteLength, 0)),
		},
		SocketAddress: {
			out: (o) => o.detail({ address: undefined, port: undefined, family: undefined, flowlabel: undefined }),
			in: ({ address, port, family, flowlabel }) => new (d.internalBinding("block_list").SocketAddress)(address, port, family, flowlabel),
		},
		KeyObjectHandle: {
			out(o) {
				const c = d.internalBinding("crypto"), type = o.getKeyType();
				return { type, data: type === c.kKeyTypePrivate ? o.export(c.kKeyFormatDER, c.kKeyEncodingPKCS8, undefined, undefined) : type === c.kKeyTypePublic ? o.export(c.kKeyFormatDER, c.kKeyEncodingSPKI) : o.export() };
			},
			in({ type, data }) {
				const c = d.internalBinding("crypto"), handle = new c.KeyObjectHandle();
				if (type === c.kKeyTypeSecret) handle.init(type, data);
				else handle.init(type, data, c.kKeyFormatDER, type === c.kKeyTypePublic ? c.kKeyEncodingSPKI : c.kKeyEncodingPKCS8, null, null);
				return handle;
			},
		},
		BlockList: {
			out: (o) => o.getRules().toReversed(),
			in(rules) {
				const list = new (d.require("internal/blocklist").BlockList)();
				list.fromJSON?.(rules);
				return list[d.require("internal/blocklist").kHandle];
			},
		},
		Histogram: {
			out: (o) => o.export(),
			in: (data) => d.internalBinding("performance").Histogram.import(data),
		},
		X509Certificate: {
			out: (o) => o.raw(),
			in: (data) => d.internalBinding("crypto").parseX509(data),
		},
	};
	const typeOf = (o: any): string | undefined => {
		const type = d.nativeType(o);
		if (type === undefined || (type in NATIVE && !/^(KeyObject|CryptoKey)$/.test(type))) return type;
		const { isKeyObject, isCryptoKey } = d.internalBinding("crypto"); // (their classes are lib's, and any's that extends them)
		return isKeyObject(o) ? "KeyObject" : isCryptoKey(o) ? "CryptoKey" : type;
	};

	// -- Messages
	function serialize(value: unknown, transfer: unknown[], source?: object): Message {
		const m: Message = { bytes: undefined!, buffers: [], shared: [], modules: [], specials: [] };
		/** By place in `specials`; the first `listed` are transferred. */
		const objects: object[] = [];
		const s = new Serializer();
		const modeOf = (o: any): number => (o instanceof Port ? (alive(o) ? kTransferable : 0) : o instanceof HostPortClass ? kTransferable : typeOf(o) !== undefined ? (typeOf(o)! in NATIVE ? kCloneable : 0) : o[kMode]);
		const special = (o: any) => o instanceof Port || o instanceof HostPortClass || o[kMode] !== undefined || typeOf(o) !== undefined;
		s._getDataCloneError = cloneError;
		s._isHostObject = special;
		s._getSharedArrayBufferId = (b: SharedArrayBuffer) => {
			const i = m.shared.indexOf(b);
			return i < 0 ? m.shared.push(b) - 1 : i;
		};
		s._getWasmModuleId = (module: WebAssembly.Module) => m.modules.push(module) - 1;
		let listed = -1;
		s._writeHostObject = (o: any) => {
			const mode = modeOf(o);
			if (!mode) throw cloneError(UNSUPPORTED);
			let i = objects.indexOf(o);
			if (mode & kTransferable && (i >= 0 || !(mode & kCloneable))) {
				if (i < 0) throw cloneError("Object that needs transfer was found in message but not listed in transferList");
			} else if (i < 0) i = objects.push(o) - 1;
			s.writeUint32(i);
		};
		const buffers: ArrayBuffer[] = [];
		for (const o of transfer as any[]) {
			if ((typeof o !== "object" && typeof o !== "function") || o === null) throw cloneError(UNTRANSFERABLE);
			if (o[kUntransferable] !== undefined) throw cloneError(NO_TRANSFER);
			if (d.types.isArrayBuffer!(o)) {
				if (o.detached || o instanceof WebAssembly.Memory) throw cloneError(NO_TRANSFER);
				if (buffers.includes(o)) throw cloneError("Transfer list contains duplicate ArrayBuffer");
				s.transferArrayBuffer(buffers.push(o) - 1, o);
				continue;
			}
			if (o === source) throw cloneError("Transfer list contains source port");
			if (!special(o)) throw cloneError(UNTRANSFERABLE);
			if (o instanceof Port && !alive(o)) throw cloneError("MessagePort in transfer list is already detached");
			if (objects.includes(o)) throw cloneError(`Transfer list contains duplicate ${o.constructor?.name ?? "Object"}`);
			if (modeOf(o) !== kTransferable) throw cloneError(UNTRANSFERABLE);
			objects.push(o);
		}
		for (let i = 0; i < objects.length; i++)
			for (const nested of (objects[i] as any)[symbols.messaging_transfer_list_symbol]?.() ?? []) {
				if (objects.includes(nested)) throw cloneError("The transfer list is invalid.");
				if (nested && special(nested)) objects.push(nested);
			}
		listed = objects.length;
		s.writeHeader();
		s.writeValue(value);
		for (const b of buffers) m.buffers.push(b.transfer());
		// (Their own data can have more of them.)
		for (let i = 0; i < objects.length; i++) {
			const o: any = objects[i];
			if (o instanceof Port) m.specials.push({ is: "port", data: detach(o) });
			else if (o instanceof HostPortClass) m.specials.push({ is: "host-port", port: o });
			else if (o[kMode] === undefined) m.specials.push({ is: "native", object: o, type: typeOf(o)! });
			else {
				const { data, deserializeInfo } = o[i < listed ? symbols.messaging_transfer_symbol : symbols.messaging_clone_symbol]();
				m.specials.push({ is: "js", info: `${deserializeInfo}` });
				s.writeValue(data);
			}
		}
		m.bytes = s.releaseBuffer();
		return m;
	}

	let createObject: (info: string) => any;
	function deserialize(m: Message): { value: unknown; ports: object[] | undefined } {
		const objects = m.specials.map((x) => {
			switch (x.is) {
				case "port": return newPort(x.data);
				case "js": return createObject(x.info);
				case "native": return NATIVE[x.type]!.copy?.(x.object) ?? x.object;
				case "host-port": return x.port;
			}
		});
		const r = new Deserializer(m.bytes);
		r._readHostObject = () => objects[r.readUint32()];
		r._getSharedArrayBufferFromId = (i: number) => m.shared[i];
		r._getWasmModuleFromId = (i: number) => m.modules[i];
		m.buffers.forEach((b, i) => r.transferArrayBuffer(i, b));
		r.readHeader();
		const value = r.readValue();
		m.specials.forEach((x, i) => {
			if (x.is === "js") objects[i][symbols.messaging_deserialize_symbol]?.(r.readValue());
		});
		return { value, ports: objects.length ? objects.filter((o) => o instanceof Port) : undefined };
	}

	// -- For another thread
	const newRing = () => new SharedArrayBuffer(RINGS, { maxByteLength: RINGS + BIGGEST });
	/** The ports here whose other end is in another thread. */
	const remotes = new Set<PortData>();
	const hold = (ring: SharedArrayBuffer, side: 0 | 1, thread: number) => void Atomics.store(ringOf({ ring }, side).head, 4, thread);
	/** `to`: the thread that gets it. */
	function toWire(m: Message | null, transfer: Transferable[], to: number): WireMessage | null {
		if (!m) return null;
		transfer.push(...m.buffers);
		return { ...m, specials: m.specials.map((x): WireSpecial => {
			switch (x.is) {
				case "port": return { is: "port", port: portToWire(x.data, transfer, to) };
				case "host-port":
					transfer.push(x.port);
					return x;
				case "native": return { is: "native", type: x.type, data: NATIVE[x.type]!.out(x.object) };
			}
			return x;
		}) };
	}
	function fromWire(m: WireMessage | null): Message | null {
		return m && { ...m, specials: m.specials.map((x): Special => {
			if (x.is === "port") return { is: "port", data: portFromWire(x.port) };
			if (x.is !== "native") return x;
			return { is: "native", type: x.type, object: NATIVE[x.type]!.in(x.data) };
		}) };
	}
	function join(p: PortData, port: HostPort, ring: SharedArrayBuffer, side: 0 | 1, next = 0, sent = 0): void {
		p.remote = { port, ring, side, next, sent };
		remotes.add(p);
		hold(ring, side, d.internalBinding("worker").threadId ?? 0);
		port.onmessage = (e) => {
			const { n, m } = e.data as Posted;
			const r = p.remote;
			if (!r || r.port !== port || n < r.next) return; // it was in the ring
			r.next = n + 1;
			readRing(r, n, false);
			receive(p, fromWire(m));
		};
		// Its thread is gone, without a word where it was stopped.
		port.addEventListener("close", () => {
			if (p.remote?.port !== port) return;
			lost(p);
		});
	}
	function lost(p: PortData): void {
		look(p);
		p.remote = undefined;
		remotes.delete(p);
		receive(p, null);
	}
	function portToWire(p: PortData, transfer: Transferable[], to: number): WirePort {
		if (p.sibling) {
			const { port1, port2 } = new HostChannel(), ring = newRing(), other = p.sibling;
			p.sibling = other.sibling = undefined;
			join(other, port1, ring, 0);
			join(p, port2, ring, 1);
		}
		const r = p.remote, queue = p.queue.map((m) => toWire(m, transfer, to));
		p.remote = undefined;
		remotes.delete(p);
		if (!r) return { side: 0, next: 0, sent: 0, queue };
		r.port.onmessage = null;
		hold(r.ring, r.side, to);
		transfer.push(r.port);
		return { port: r.port, ring: r.ring, side: r.side, next: r.next, sent: r.sent, queue };
	}
	function portFromWire(w: WirePort): PortData {
		const p = new PortData();
		p.queue = w.queue.map(fromWire);
		if (w.port) join(p, w.port, w.ring!, w.side, w.next, w.sent);
		return p;
	}
	function sendRemote(r: NonNullable<PortData["remote"]>, m: Message | null): void {
		const transfer: Transferable[] = [], w = toWire(m, transfer, ringOf(r, 1 - r.side).head[4]!), n = r.sent++;
		if (!w || !(w.shared.length || w.modules.length || w.specials.length || w.buffers.some((b) => b.resizable))) writeRing(r, n, w);
		r.port.postMessage({ n, m: w } satisfies Posted, transfer);
	}
	const ringOf = (r: { ring: SharedArrayBuffer }, side: number) => ({ head: new Int32Array(r.ring, side * (HEAD + RING), 5), bytes: new Uint8Array(r.ring, side * (HEAD + RING) + HEAD, RING) });
	const copy = (ring: Uint8Array, at: number, data: Uint8Array, out: boolean) => {
		at = (at >>> 0) % RING;
		const first = Math.min(data.length, RING - at);
		if (out) {
			data.set(ring.subarray(at, at + first));
			data.set(ring.subarray(0, data.length - first), first);
		} else {
			ring.set(data.subarray(0, first), at);
			ring.set(data.subarray(first), 0);
		}
	};
	const taken = (r: { ring: SharedArrayBuffer }) => new Int32Array(r.ring, 12, 1);
	/**
	 * A record: the message's number, its size and its bytes; no size (-1): the other end closed; -2: they are behind
	 * the rings, and their size is here. The bytes: how many buffers there are, the size of each, that of the rest, all of them.
	 */
	function writeRing(r: { ring: SharedArrayBuffer; side: 0 | 1 }, n: number, m: WireMessage | null): void {
		const { head, bytes } = ringOf(r, r.side);
		const parts = m ? [...m.buffers.map((b) => new Uint8Array(b)), m.bytes] : [];
		if (m) parts.unshift(new Uint8Array(Uint32Array.of(m.buffers.length, ...parts.map((p) => p.length)).buffer));
		const length = parts.reduce((sum, p) => sum + p.length, 0), written = head[0]!;
		const room = RING - ((written - Atomics.load(head, 1)) >>> 0), behind = 8 + length > room;
		if (behind) {
			if (room < 12 || length > (Atomics.load(head, 2) ? BIGGEST : BIG) || !r.ring.growable || Atomics.compareExchange(taken(r), 0, 0, 1)) return;
			try {
				if (r.ring.byteLength < RINGS + length) r.ring.grow(RINGS + length);
			} catch { // no memory: it comes the other way
				return void Atomics.store(taken(r), 0, 0);
			}
		}
		const to = behind ? new Uint8Array(r.ring, RINGS, length) : undefined;
		copy(bytes, written, new Uint8Array(Int32Array.of(n, behind ? -2 : m ? length : -1, length).buffer, 0, behind ? 12 : 8), false);
		let at = 0;
		for (const p of parts) {
			if (to) to.set(p, at);
			else copy(bytes, written + 8 + at, p, false);
			at += p.length;
		}
		Atomics.store(head, 0, (written + (behind ? 12 : 8 + length)) | 0);
	}
	/** The bytes of message `n`, if they are there; those before it are done with, and so is this one if not `wanted`. */
	function readRing(r: { ring: SharedArrayBuffer; side: 0 | 1 }, n: number, wanted: boolean): Uint8Array | null | undefined {
		const { head, bytes } = ringOf(r, 1 - r.side);
		for (;;) {
			const read = head[1]!;
			if (read === Atomics.load(head, 0)) return undefined;
			const record = new Uint8Array(8);
			copy(bytes, read, record, true);
			const [number, size] = new Int32Array(record.buffer) as unknown as [number, number];
			if (number > n) return undefined;
			let data: Uint8Array | null = null;
			if (size === -2) {
				if (number === n && wanted) {
					copy(bytes, read + 8, record, true);
					data = new Uint8Array(r.ring, RINGS, new Uint32Array(record.buffer)[0]).slice();
				}
				Atomics.store(taken(r), 0, 0);
			} else if (number === n && wanted && size >= 0) copy(bytes, read + 8, (data = new Uint8Array(size)), true);
			Atomics.store(head, 1, (read + (size === -2 ? 12 : 8 + Math.max(size, 0))) | 0);
			if (number === n) return data;
		}
	}
	/** What has come from the other thread since the last turn. */
	function look(p: PortData): void {
		const r = p.remote;
		if (!r) return;
		for (let data; (data = readRing(r, r.next, true)) !== undefined; r.next++) p.queue.push(data && fromRing(data));
	}
	function fromRing(data: Uint8Array): Message {
		const [count] = new Uint32Array(data.buffer, 0, 1) as unknown as [number], sizes = new Uint32Array(data.buffer, 4, count + 1);
		let at = 8 + 4 * count;
		const parts = Array.from(sizes, (size) => data.slice(at, (at += size))), bytes = parts.pop()!;
		return { bytes, buffers: parts.map((b) => b.buffer as ArrayBuffer), shared: [], modules: [], specials: [] };
	}

	// -- Ports
	const receive = (p: PortData, m: Message | null): void => {
		p.queue.push(m);
		p.owner?.wake();
	};
	/** The other end hears that this one is gone, and so does this one. */
	function disentangle(p: PortData): void {
		if (p.group) {
			p.group.ports.delete(p);
			if (!p.group.ports.size) {
				p.group.host.close();
				groups.delete(p.group.name);
			}
			p.group = undefined;
		} else if (p.sibling) {
			const other = p.sibling;
			p.sibling = other.sibling = undefined;
			receive(other, null);
		} else if (p.remote) {
			sendRemote(p.remote, null);
			p.remote.port.onmessage = null;
			p.remote.port.close();
			p.remote = undefined;
			remotes.delete(p);
		}
	}
	const groups = new Map<string, Group>();
	function dispatch(from: PortData, m: Message): boolean | undefined {
		if (from.group) {
			if (m.specials.length || m.buffers.length) {
				if (from.group.ports.size > 2) return void emitWarning("Transferables cannot be used with multiple destinations.");
			} else from.group.host.postMessage(toWire(m, [], 0));
			for (const p of from.group.ports) if (p !== from) receive(p, m);
			return from.group.ports.size > 1;
		}
		if (from.sibling) {
			if (m.specials.some((x) => x.is === "port" && x.data === from.sibling)) {
				emitWarning("The target port was posted to itself, and the communication channel was lost");
				from.sibling = undefined;
				receive(from, null);
				return true;
			}
			receive(from.sibling, m);
			return true;
		}
		if (!from.remote) return false;
		sendRemote(from.remote, m);
		return true;
	}
	const { emitWarning } = d;

	/** What C++ has of a port (MessagePort in node_messaging.h, and HandleWrap). */
	class State implements Owner {
		data: PortData | undefined;
		state: "open" | "closing" | "closed" = "open";
		receiving = false;
		refed = false;
		wrap: AsyncWrap | undefined;
		woken = false;
		port: any;
		constructor(port: any) {
			this.port = port;
		}
		ref(on: boolean): void {
			if (this.state === "closed" || on === this.refed) return;
			this.refed = on;
			d.loop.hold(on ? 1 : -1);
		}
		wake(): void {
			if (this.woken || this.state !== "open") return;
			this.woken = true;
			d.loop.later(() => {
				this.woken = false;
				this.deliver(false);
			}, false);
		}
		/** The next message; undefined: none. */
		take(force: boolean): Message | undefined {
			const p = this.data!;
			if (force && !p.queue.length) {
				if (p.remote) Atomics.store(ringOf(p.remote, 1 - p.remote.side).head, 2, 1);
				look(p);
			}
			if (!p.queue.length || (!(this.receiving || force) && p.queue[0])) return undefined;
			const m = p.queue.shift()!;
			if (m) return m;
			this.close();
			return undefined;
		}
		/** One message for a turn, so that the promises of its listeners go before the next. */
		deliver(all: boolean): void {
			if (this.state !== "open") return;
			while (this.data) {
				const m = this.take(all);
				if (!m) return;
				let got: ReturnType<typeof deserialize> | undefined, error: unknown;
				try {
					got = deserialize(m);
				} catch (e) {
					error = e;
				}
				if (this.data?.queue.length) this.wake();
				this.wrap!.call(() => {
					if (got) d.perContext.emitMessage.call(this.port, got.value, got.ports, "message");
					else d.perContext.emitMessage.call(this.port, error, undefined, "messageerror");
				});
				// A port that its listener closed gives the messages that were there before all the same.
				if (!all && this.state === "open") return;
			}
		}
		close(): void {
			if (this.state !== "open") return;
			this.state = "closing";
			d.loop.later(() => {
				const p = this.data;
				this.ref(false);
				this.state = "closed";
				this.data = undefined;
				if (p) {
					p.owner = undefined;
					disentangle(p);
				}
				this.wrap!.call(() => this.port[symbols.handle_onclose]?.());
				this.wrap!.destroy();
			}, this.refed);
		}
	}
	const states = new WeakMap<object, State>();
	const alive = (port: object): boolean => {
		const s = states.get(port);
		return !!s?.data && s.state === "open";
	};
	const detach = (port: object): PortData => {
		const s = states.get(port)!, p = s.data!;
		s.close();
		p.owner = undefined;
		s.data = undefined;
		return p;
	};
	const stateOf = (port: unknown): State | undefined => (typeof port === "object" && port !== null ? states.get(port) : undefined);
	const transferList = (v: any): unknown[] => {
		if (v === undefined || v === null) return [];
		if (typeof v !== "object" && typeof v !== "function") throw plain("ERR_INVALID_ARG_TYPE", "Optional transferList argument must be an iterable");
		const read = (o: any): unknown[] | undefined => (Array.isArray(o) ? Array.from(o) : o !== null && typeof o === "object" ? iterate(o) : undefined);
		const list = read(v);
		if (list) return list;
		if (v.transfer === undefined) return [];
		const given = read(v.transfer);
		if (!given) throw plain("ERR_INVALID_ARG_TYPE", "Optional options.transfer argument must be an iterable");
		return given;
	};
	/** An object with its own next() alone, as C++ reads it. */
	function iterate(o: any): unknown[] | undefined {
		const isObject = (v: any): boolean => (typeof v === "object" && v !== null) || typeof v === "function";
		const method = o[Symbol.iterator], iterator = typeof method === "function" ? method.call(o) : undefined;
		const next = isObject(iterator) ? iterator.next : undefined, out: unknown[] = [];
		if (typeof next !== "function") return undefined;
		for (;;) {
			const r = next.call(iterator);
			if (!isObject(r)) return undefined;
			if (r.done) return out;
			out.push(r.value);
		}
	}

	class HandleWrap {
		close(cb?: () => void): void {
			void cb;
			stateOf(this)?.close();
		}
		hasRef(): boolean | undefined {
			const s = stateOf(this);
			if (!s) throw new TypeError("Illegal invocation");
			return s.state !== "closed" ? s.refed : undefined;
		}
		getAsyncId(): number { return stateOf(this)?.wrap!.id ?? -1; }
		ref(): void { stateOf(this)?.ref(true); }
		unref(): void { stateOf(this)?.ref(false); }
	}
	const Port: any = function MessagePort() {
		throw plain("ERR_CONSTRUCT_CALL_INVALID", "Constructor cannot be called");
	};
	class PortMethods extends HandleWrap {
		postMessage(...args: [unknown?, unknown?]): boolean | undefined {
			if (!args.length) throw plain("ERR_MISSING_ARGS", "Not enough arguments to MessagePort.postMessage");
			const transfer = transferList(args[1]), s = stateOf(this);
			const m = serialize(args[0], transfer, this);
			if (!s?.data || s.state !== "open") return undefined;
			return dispatch(s.data, m);
		}
		start(): void {
			const s = stateOf(this);
			if (!s?.data) return;
			s.receiving = true;
			if (s.data.queue.length) s.wake();
		}
	}
	Object.setPrototypeOf(Port, HandleWrap);
	Object.defineProperty(Port, "name", { value: "MessagePort" }); // whatever a bundler made of it
	Object.defineProperty(Port, "prototype", { value: PortMethods.prototype, writable: false });
	Object.defineProperty(Port.prototype, "constructor", { value: Port, writable: true, configurable: true });
	function newPort(data = new PortData()): any {
		const port = Object.create(Port.prototype), s = new State(port);
		states.set(port, s);
		s.data = data;
		s.wrap = new AsyncWrap(d.require, port, "MESSAGEPORT");
		port[symbols.oninit]?.();
		data.owner = s;
		if (data.queue.length) s.wake();
		return port;
	}
	const checked = (port: unknown): State | undefined => {
		if (!(port instanceof Port)) throw plain("ERR_INVALID_ARG_TYPE", 'The "port" argument must be a MessagePort instance');
		return stateOf(port);
	};

	const MessageChannel = function MessageChannel(this: any) {
		if (!new.target) throw plain("ERR_CONSTRUCT_CALL_REQUIRED", "Class constructor MessageChannel cannot be invoked without `new`");
		const a = newPort(), b = newPort(), [x, y] = [states.get(a)!.data!, states.get(b)!.data!];
		x.sibling = y;
		y.sibling = x;
		this.port1 = a;
		this.port2 = b;
	};

	return {
		newRing,
		fromHost(port, ring, side) {
			const p = new PortData();
			join(p, port, ring, side);
			return newPort(p);
		},
		hold,
		gone(thread) {
			// What it posted before may still be on its way here.
			for (const p of remotes) if (ringOf(p.remote!, 1 - p.remote!.side).head[4] === thread) d.loop.later(() => p.remote && remotes.has(p) && lost(p), false, 4);
		},
		binding: {
			MessagePort: Port,
			MessageChannel,
			DOMException: d.perContext.DOMException,
			setDeserializerCreateObjectFunction: (f: typeof createObject) => void (createObject = f),
			stopMessagePort(port: unknown) {
				const s = stateOf(port);
				if (s) s.receiving = false;
			},
			checkMessagePort: (port: unknown) => port instanceof Port,
			drainMessagePort: (port: unknown) => stateOf(port)?.deliver(true),
			receiveMessageOnPort(port: unknown) {
				const s = checked(port);
				const m = s?.data && s.state === "open" ? s.take(true) : undefined;
				return m ? deserialize(m).value : symbols.no_message_symbol;
			},
			moveMessagePortToContext(port: unknown) {
				const s = checked(port);
				if (!s || s.state !== "open") throw plain("ERR_CLOSED_MESSAGE_PORT", "Cannot send data on closed MessagePort");
				const { data } = s;
				s.data = undefined;
				data!.owner = undefined;
				return newPort(data);
			},
			broadcastChannel(name: string) {
				let g = groups.get(name);
				if (!g) {
					const host = new HostBroadcast(`nodecompat:${d.scope()}:${name}`);
					g = { name, ports: new Set(), host };
					groups.set(name, g);
					host.onmessage = (e) => {
						for (const p of g!.ports) receive(p, fromWire(e.data));
					};
				}
				const data = new PortData();
				data.group = g;
				g.ports.add(data);
				return newPort(data);
			},
			structuredClone: (value: unknown, options?: { transfer?: unknown[] }) => deserialize(serialize(value, options?.transfer ?? [])).value,
			exposeLazyDOMExceptionProperty: (target: object) => void Object.defineProperty(target, "DOMException", { value: d.perContext.DOMException, configurable: true, writable: true, enumerable: false }),
		},
	};
}
