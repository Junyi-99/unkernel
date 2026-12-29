// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Sessions with the V8 inspector of a worker, for Node hosts (inspect-host.ts).
// A worker's inspector serves a session of another thread also while it is
// paused, and that is what the platform's NodeWorker domain gives: sessions
// with the workers of a process, over a session with its main thread. It
// shows all of them; those that are not the one asked for are let go at once.

import { isMainThread, Worker } from "node:worker_threads";
import type { Session } from "node:inspector";
import { refusal } from "./inspect-filter.ts";
import type { InspectTarget } from "./inspect-host.ts";

/** The runtime's directory: what is in it reads as Node's own internal modules do (not in a path of the host's). */
const OWN = new URL("./", import.meta.url).href;

/** Sessions that may have a worker paused. The host's process cannot end while one is: its exit waits for the worker, forever. */
const paused = new Set<() => void>();
const releaseAll = () => { for (const close of paused) close(); };

/** A session with the main thread, whose NodeWorker domain knows the workers. */
function platformSession(): Session {
	// Loaded when it is needed: it is the platform's, which starts nothing by itself.
	const { Session: PlatformSession } = process.getBuiltinModule("node:inspector");
	const s = new PlatformSession() as Session & { connectToMainThread(): void };
	if (isMainThread) s.connect();
	else s.connectToMainThread();
	return s;
}

/**
 * Runs a function when NodeWorker.enable is safe. It goes through the list of the process's workers and calls
 * JavaScript for each, which can be interrupted to take one that has just ended off that same list: the process then
 * crashes (node::inspector::WorkerManager::SetAutoAttach). Not in the event of a message from a worker: Node handles
 * such messages one after another, and the end of a worker is one of them. So a worker of our own, which does nothing
 * else, is asked for an answer. (Not the program's: it may be blocked, and would have a session it did not ask for.)
 */
let safely: ((fn: () => void) => void) | undefined;
function createSafely(): (fn: () => void) => void {
	const asked: (() => void)[] = [];
	const s = platformSession();
	let sessionId: string | undefined;
	const ask = () => s.post("NodeWorker.sendMessageToWorker", { sessionId: sessionId!, message: '{"id":1,"method":"Schema.getDomains"}' });
	s.on("NodeWorker.attachedToWorker", ({ params }) => {
		if (sessionId !== undefined || !params.workerInfo.title.startsWith(`[worker ${echo.threadId}]`)) return s.post("NodeWorker.detach", { sessionId: params.sessionId });
		sessionId = params.sessionId;
		if (asked.length) ask();
	});
	s.on("NodeWorker.receivedMessageFromWorker", () => { for (const fn of asked.splice(0)) fn(); });
	const echo = new Worker("require('node:worker_threads').parentPort.on('message', () => {})", { eval: true, env: {}, execArgv: [] });
	echo.unref();
	// This one is not safe in that way: it is done once, with the first program, when no worker has ended yet.
	s.post("NodeWorker.enable", { waitForDebuggerOnStart: false });
	return (fn) => {
		if (asked.push(fn) === 1 && sessionId !== undefined) ask();
	};
}

export function inspectWorker(main: () => number): InspectTarget {
	safely ??= createSafely();
	return {
		connect(on, thread = main()) {
			const s = platformSession();
			let sessionId: string | undefined, closed = false;
			const waiting: string[] = [];
			const send = (id: string, message: string) => s.post("NodeWorker.sendMessageToWorker", { sessionId: id, message });
			// The platform's events can come in the middle of any function here: what they look at is changed first, and then
			// it is seen what they have done.
			const flush = () => { while (sessionId !== undefined && waiting.length) send(sessionId, waiting.shift()!); };
			s.on("NodeWorker.attachedToWorker", ({ params }) => {
				if (sessionId === undefined && params.workerInfo.title.startsWith(`[worker ${thread}]`)) {
					sessionId = params.sessionId;
					flush();
				} else s.post("NodeWorker.detach", { sessionId: params.sessionId });
			});
			s.on("NodeWorker.receivedMessageFromWorker", ({ params }) => {
				if (params.sessionId === sessionId && !closed) on.message(params.message.replaceAll(OWN, "node:nodecompat/"));
			});
			s.on("NodeWorker.detachedFromWorker", ({ params }) => {
				if (params.sessionId !== sessionId || closed) return;
				closed = true;
				on.gone();
			});
			safely!(() => {
				if (!closed) s.post("NodeWorker.enable", { waitForDebuggerOnStart: false });
			});
			const close = () => {
				const was = closed;
				closed = true;
				paused.delete(close);
				// First that: a worker paused in a session that just goes away stays paused, and cannot be terminated.
				if (sessionId !== undefined && !was) send(sessionId, '{"id":0,"method":"Debugger.disable"}');
				s.disconnect();
				if (!paused.size) process.off("exit", releaseAll);
			};
			if (!paused.size) process.once("exit", releaseAll);
			paused.add(close);
			return {
				dispatch(message) {
					if (closed) return;
					const no = refusal(message);
					if (no !== undefined) return on.message(no);
					waiting.push(message);
					flush();
				},
				close,
			};
		},
	};
}
