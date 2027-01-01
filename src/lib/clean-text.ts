// A line of text as people type it or other systems send it. Nothing of the server is imported here.

// Zero-width and text-direction characters. The two joiners (U+200C, U+200D) stay: Indian and Arabic scripts need them.
const UNSEEN = /[\u00ad\u061c\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g;
const JOINERS = /[\u200c\u200d]/;

// Each run of spaces and line ends is looked at once: time may not grow with the square of its length (one long name would stop the server).
const GAPS = /[\s\p{Cc}\u2028\u2029]+/gu, LINE_END = /[\p{Cc}\u2028\u2029]/u;
/** One line, without the characters nobody can see and the spaces around it. */
export const cleanLine = (text: string): string => text.replaceAll("\0", "").replace(/\p{Cs}/gu, "").replace(UNSEEN, "").replace(GAPS, (gap) => (LINE_END.test(gap) ? " " : gap)).trim();

const isSeen = (character: string) => !/^\p{M}$/u.test(character) && !JOINERS.test(character);
/** How many characters can be seen: a vowel sign or an accent belongs to its letter. */
export const visibleLength = (text: string): number => [...text].filter(isSeen).length;

/** The start of a text: at most `seen` characters that can be seen and `all` in total. No letter loses its signs. */
export function cutLine(text: string, seen: number, all: number): string {
  let count = 0, total = 0, kept = "";
  for (const character of text) {
    if ((isSeen(character) && ++count > seen) || ++total > all) break;
    kept += character;
  }
  return kept.trim();
}
