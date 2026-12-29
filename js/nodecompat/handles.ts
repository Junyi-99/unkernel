// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// What the program keeps open, as libuv's list of handles: the bindings under
// Node's own lib/ (netbinding.ts, udpbinding.ts, childbinding.ts,
// fsbinding.ts, stdio.ts, processbinding.ts) tell of theirs here, and
// process._getActiveHandles() and getActiveResourcesInfo() read it. One
// program runs in a worker, so there is one list.

export interface Handle {
	/** Its name in getActiveResourcesInfo(). */
	readonly resource: string;
	hasRef(): boolean;
}

const handles = new Set<Handle>();

export const track = (h: Handle): void => void handles.add(h);
export const untrack = (h: Handle): void => void handles.delete(h);
/** Those that are not unref'd, oldest first. */
export const active = (): Handle[] => [...handles].filter((h) => h.hasRef());
