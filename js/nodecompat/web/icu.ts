// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// internalBinding("icu"), for which Node has its C++ on ICU (node_i18n.cc):
// here on the browser's own decoders and its regular expressions' tables of
// Unicode, so that no copy of ICU's data is needed.

const { TextDecoder, TextEncoder } = globalThis;

const FLUSH = 1, FATAL = 2, IGNORE_BOM = 4;
const ILLEGAL_ARGUMENT = 1, INVALID_CHAR_FOUND = 10;
const ERRORS: Record<number, string> = { 0: "U_ZERO_ERROR", [ILLEGAL_ARGUMENT]: "U_ILLEGAL_ARGUMENT_ERROR", [INVALID_CHAR_FOUND]: "U_INVALID_CHAR_FOUND" };

export const invalidData = (encoding: string) => Object.assign(new TypeError(`The encoded data was not valid for encoding ${encoding}`), { code: "ERR_ENCODING_INVALID_ENCODED_DATA" });

/** Its bytes; copied out of shared memory, which a browser's decoder does not take. */
export function bytesOf(v: ArrayBufferView | ArrayBufferLike): Uint8Array<ArrayBuffer> {
	if ((v as any).detached) return new Uint8Array(0);
	const u = ArrayBuffer.isView(v) ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : new Uint8Array(v);
	return (u.buffer instanceof SharedArrayBuffer ? u.slice() : u) as Uint8Array<ArrayBuffer>;
}

const EMOJI = /\p{Emoji_Presentation}/u, NO_WIDTH = /[\p{Cc}\p{Cf}\p{Me}\p{Mn}\p{Emoji_Modifier}]/u;
const WIDE = /[\u1100-\u115f\u231a\u231b\u2329\u232a\u23e9-\u23ec\u23f0\u23f3\u25fd\u25fe\u2614\u2615\u2648-\u2653\u267f\u2693\u26a1\u26aa\u26ab\u26bd\u26be\u26c4\u26c5\u26ce\u26d4\u26ea\u26f2\u26f3\u26f5\u26fa\u26fd\u2705\u270a\u270b\u2728\u274c\u274e\u2753-\u2755\u2757\u2795-\u2797\u27b0\u27bf\u2b1b\u2b1c\u2b50\u2b55\u2e80-\u303e\u3041-\u4dbf\u4e00-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{16fe0}-\u{18dff}\u{1aff0}-\u{1b2ff}\u{1f200}-\u{1f265}\u{1f300}-\u{1f64f}\u{1f900}-\u{1f9ff}\u{20000}-\u{3fffd}]/u;
const AMBIGUOUS_WIDE = /[\u00a1\u00a4\u00a7\u00a8\u00aa\u00ad\u00ae\u00b0-\u00b4\u00b6-\u00ba\u00bc-\u00bf\u2010\u2013-\u2016\u2018\u2019\u201c\u201d\u2020-\u2022\u2024-\u2027\u2030\u2460-\u24e9\u24eb-\u254b\ue000-\uf8ff]/;

/** `Buffer`: lib's, for what transcode() makes. */
export function icuBinding(Buffer: () => typeof import("node:buffer").Buffer) {
	const decoders = new WeakMap<object, TextDecoder>();
	class Converter {}
	const column = (c: string, ambiguous: boolean): number => {
		if (EMOJI.test(c)) return NO_WIDTH.test(c) && !WIDE.test(c) ? 0 : 2;
		if (c !== "\u00ad" && NO_WIDTH.test(c)) return 0;
		return WIDE.test(c) || (ambiguous && AMBIGUOUS_WIDE.test(c)) ? 2 : 1;
	};
	return {
		icuErrName: (status: number) => ERRORS[status] ?? "U_INTERNAL_PROGRAM_ERROR",
		transcode(source: Uint8Array, from: string, to: string): Uint8Array | number {
			const known = ["ascii", "latin1", "ucs2", "utf16le", "utf8"];
			if (!known.includes(from) || !known.includes(to)) return ILLEGAL_ARGUMENT;
			const text = from === "utf8" ? new TextDecoder().decode(bytesOf(source)) : Buffer().from(source.buffer, source.byteOffset, source.length).toString(from === "ascii" ? "latin1" : from as BufferEncoding);
			if (to === "utf8") return Buffer().from(new TextEncoder().encode(text));
			if (to === "ucs2" || to === "utf16le") return Buffer().from(text, "utf16le");
			// What the encoding has no byte for is a "?", one for each character.
			return Buffer().from(text.replace(to === "ascii" ? /[^\0-\x7f]/gu : /[^\0-\xff]/gu, "?"), "latin1");
		},
		getStringWidth(text: string, ambiguous?: boolean, expand?: boolean): number {
			let width = 0, before = "";
			for (const c of text) {
				if (expand !== false || before !== "\u200d" || !/[\p{Emoji_Presentation}\p{Emoji_Modifier}]/u.test(c)) width += column(c, ambiguous === true);
				before = c;
			}
			return width;
		},
		hasConverter(label: string): boolean {
			try {
				return !!new TextDecoder(label);
			} catch {
				return false;
			}
		},
		getConverter(label: string, flags: number): object | undefined {
			try {
				const c = new Converter();
				decoders.set(c, new TextDecoder(label, { fatal: !!(flags & FATAL), ignoreBOM: !!(flags & IGNORE_BOM) }));
				return c;
			} catch {
				return undefined;
			}
		},
		decode(converter: object, input: ArrayBufferView | ArrayBufferLike, flags: number, encoding: string): string {
			if (!ArrayBuffer.isView(input) && !(input instanceof ArrayBuffer) && !(input instanceof SharedArrayBuffer))
				throw Object.assign(new TypeError('The "input" argument must be an instance of SharedArrayBuffer, ArrayBuffer or ArrayBufferView.'), { code: "ERR_INVALID_ARG_TYPE" });
			try {
				return decoders.get(converter)!.decode(bytesOf(input), { stream: !(flags & FLUSH) });
			} catch {
				throw invalidData(encoding);
			}
		},
	};
}
