// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// What a debugger, or a Session of the program's own, does not get to ask the
// platform's V8 inspector (inspect-node.ts, inspectorbinding.ts).

/**
 * NodeRuntime.notifyWhenWaitingForDisconnect makes a worker wait, at its end, for the session to go, and nothing ends
 * that wait: not the session's end, nor worker.terminate(), so that the host's process could not exit either.
 */
const REFUSED = new Set(["NodeRuntime.notifyWhenWaitingForDisconnect"]);

/** The answer to a message that is not for the engine; undefined: it may have it. */
export function refusal(message: string): string | undefined {
	let m: { id?: unknown; method?: unknown };
	try {
		m = JSON.parse(message);
	} catch {
		return undefined; // the engine says what is wrong with it
	}
	if (typeof m?.method !== "string" || !REFUSED.has(m.method)) return undefined;
	return JSON.stringify({ id: m.id, error: { code: -32601, message: `'${m.method}' is not supported by nodecompat` } });
}
