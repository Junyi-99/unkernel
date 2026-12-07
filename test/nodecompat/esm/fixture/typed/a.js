// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
import { b } from "./b.js";
export const a = "a+" + b;
export const meta = [import.meta.url.split("/").slice(-2).join("/"), import.meta.dirname.split("/").slice(-1)[0], import.meta.filename.split("/").slice(-1)[0]];
