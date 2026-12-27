/** "an opportunity", "a user", "an SMS": the word with its article, for a sentence that is put together. */
export function withArticle(words: string): string {
  const first = words.trim().split(/\s+/)[0] ?? "";
  // An abbreviation is read letter by letter; most of these letters begin with a vowel sound.
  const vowel = /^[A-Z]{2,}$/.test(first) ? /^[AEFHILMNORSX]/.test(first) : /^[aeio]/i.test(first) || /^u(?!ni|se|ti)/i.test(first);
  return `${vowel ? "an" : "a"} ${words}`;
}
