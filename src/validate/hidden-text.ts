/**
 * Hidden text (docs/plan.md, section 6.4): characters a reviewer does not see in a pull request but a
 * model reads (Rules File Backdoor, GlassWorm). Used at validate, at plan time and at apply, on every
 * text file, rendered output and answer.
 */

export type HiddenKind = 'zero-width' | 'bidi-control' | 'tag' | 'variation-selector' | 'format';

export interface HiddenChar {
  /** UTF-16 offset in the text. */
  index: number;
  /** 1-based. */
  line: number;
  /** 1-based, in code points. */
  column: number;
  codePoint: number;
  kind: HiddenKind;
}

// Written as escapes: the ranges of a check for invisible characters must be visible to whoever
// reviews it. The listed ranges are named on their own because some of their code points are
// unassigned, so not in category Cf (U+E0000 and most tag characters), and must still be refused.
// Default_Ignorable_Code_Point adds what renders as nothing without being Cf: variation selectors
// (U+FE00–U+FE0F, U+E0100–U+E01EF, which GlassWorm-style payloads are encoded in), Hangul fillers
// (U+115F, U+1160, U+3164, U+FFA0), the combining grapheme joiner (U+034F) and the like.
const CANDIDATE =
  /[\u200B-\u200F\u2060-\u2064\uFEFF\u202A-\u202E\u2066-\u2069\u{E0000}-\u{E007F}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
const EMOJI = /\p{Extended_Pictographic}/u;
const EMOJI_MODIFIER = /\p{Emoji_Modifier}/u;
/** Characters that have an emoji or a text presentation, chosen by U+FE0F or U+FE0E after them. */
const EMOJI_BASE = /\p{Emoji}/u;
const ZWJ = 0x200d;
const VARIATION_SELECTOR_15 = 0xfe0e;
const VARIATION_SELECTOR_16 = 0xfe0f;

function kindOf(cp: number): HiddenKind {
  if ((cp >= 0x200b && cp <= 0x200f) || (cp >= 0x2060 && cp <= 0x2064) || cp === 0xfeff) {
    return 'zero-width';
  }
  if ((cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069)) return 'bidi-control';
  if (cp >= 0xe0000 && cp <= 0xe007f) return 'tag';
  if ((cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef)) {
    return 'variation-selector';
  }
  return 'format';
}

/**
 * U+FE0E and U+FE0F pick the text or emoji look of the character just before them (`\u26A0\uFE0F`, `1\uFE0F\u20E3`).
 * Only one is allowed, right after such a character: a run of selectors is a payload, not a look.
 */
function isPresentationSelector(text: string, index: number, cp: number): boolean {
  if (cp !== VARIATION_SELECTOR_15 && cp !== VARIATION_SELECTOR_16) return false;
  const before = codePointBefore(text, index);
  return before !== undefined && EMOJI_BASE.test(before);
}

function codePointBefore(text: string, index: number): string | undefined {
  if (index === 0) return undefined;
  const low = text.charCodeAt(index - 1);
  if (low >= 0xdc00 && low <= 0xdfff && index >= 2) {
    const high = text.charCodeAt(index - 2);
    if (high >= 0xd800 && high <= 0xdbff) return text.slice(index - 2, index);
  }
  return text.slice(index - 1, index);
}

/**
 * U+200D joins emoji into one picture (a family, a profession). It is allowed only between an emoji
 * (possibly with a skin tone or the emoji presentation selector) and another emoji.
 */
function isEmojiJoiner(text: string, index: number): boolean {
  const before = codePointBefore(text, index);
  const after = text.codePointAt(index + 1);
  if (before === undefined || after === undefined) return false;
  const beforeOk =
    EMOJI.test(before) ||
    EMOJI_MODIFIER.test(before) ||
    before.codePointAt(0) === VARIATION_SELECTOR_16;
  return beforeOk && EMOJI.test(String.fromCodePoint(after));
}

/** Hidden characters in the text, in order, at most `limit` of them. */
export function findHiddenText(text: string, limit = Number.POSITIVE_INFINITY): HiddenChar[] {
  const found: HiddenChar[] = [];
  // Lines are counted incrementally so that a text full of hidden characters stays linear.
  let line = 1;
  let lineStart = 0;
  let counted = 0;
  CANDIDATE.lastIndex = 0;
  let match = CANDIDATE.exec(text);
  while (match !== null && found.length < limit) {
    const index = match.index;
    const cp = text.codePointAt(index) ?? 0;
    const allowed =
      (cp === ZWJ && isEmojiJoiner(text, index)) || isPresentationSelector(text, index, cp);
    if (!allowed) {
      for (
        let nl = text.indexOf('\n', counted);
        nl !== -1 && nl < index;
        nl = text.indexOf('\n', nl + 1)
      ) {
        line++;
        lineStart = nl + 1;
      }
      counted = index;
      const column = [...text.slice(lineStart, index)].length + 1;
      found.push({ index, line, column, codePoint: cp, kind: kindOf(cp) });
    }
    match = CANDIDATE.exec(text);
  }
  return found;
}

const KIND_NAMES: Readonly<Record<HiddenKind, string>> = {
  'zero-width': 'a zero-width character',
  'bidi-control': 'a bidirectional control character',
  tag: 'a Unicode tag character',
  'variation-selector': 'a variation selector that changes nothing visible',
  format: 'an invisible format character',
};

/** `U+200B (a zero-width character)`. */
export function describeHiddenChar(char: HiddenChar): string {
  const hex = char.codePoint.toString(16).toUpperCase().padStart(4, '0');
  return `U+${hex} (${KIND_NAMES[char.kind]})`;
}
