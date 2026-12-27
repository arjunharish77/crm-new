// Search over the help pages, worked out in the reader's browser from one small file.
export type HelpSearchEntry = { path: string; title: string; section: string; summary: string; keywords: string[]; screens: string[]; headings: Array<{ text: string; id: string }>; text: string };
export type HelpSearchHit = { path: string; title: string; section: string; line: string; anchor: string | null };

// Words people use for something the CRM calls by another name.
const SAME: Record<string, string[]> = {
  deal: ["opportunity"], deals: ["opportunity"], customer: ["lead"], student: ["lead"], contact: ["lead"], enquiry: ["lead"], inquiry: ["lead"], prospect: ["lead"],
  ticket: ["case"], complaint: ["case"], login: ["sign"], logout: ["sign"], signin: ["sign"], disposition: ["outcome"], incentive: ["commission"], download: ["export"], upload: ["import"],
  chatgpt: ["ai"], claude: ["ai"], mail: ["email"], remove: ["delete"], add: ["create"], create: ["add"], new: ["add", "create"], edit: ["change"], change: ["edit"], followup: ["task"], reminder: ["task"], filter: ["view"], otp: ["two-step"], mfa: ["two-step"], "2fa": ["two-step"],
};
const SMALL = new Set(["a", "an", "the", "to", "of", "in", "on", "for", "and", "or", "is", "it", "my", "i", "do", "how", "can", "what", "with", "from", "me", "we", "you"]);

export const words = (text: string) => text.toLowerCase().replace(/[’']/g, "").split(/[^a-z0-9-]+/).filter(Boolean);

function oneApart(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
  const same = (x: string, y: string) => x === y;
  return same(a.slice(i + 1), b.slice(i + 1)) || same(a.slice(i), b.slice(i + 1)) || same(a.slice(i + 1), b.slice(i))
    || (a[i] === b[i + 1] && a[i + 1] === b[i] && same(a.slice(i + 2), b.slice(i + 2)));
}
/** 3: the whole word, one or many. 2: its start. 1: one letter off. 0: no. */
function near(typed: string, word: string): number {
  if (typed === word || `${typed}s` === word || typed === `${word}s`) return 3;
  if (typed.length >= 2 && word.startsWith(typed)) return 2;
  if (typed.length >= 5 && typed.startsWith(word) && typed.length - word.length <= 2 && word.length >= 4) return 2;
  return typed.length >= 5 && oneApart(typed, word) ? 1 : 0;
}
const best = (typed: string, list: string[]) => list.reduce((most, word) => Math.max(most, near(typed, word)), 0);

export function searchHelp(entries: HelpSearchEntry[], query: string, limit = 8): HelpSearchHit[] {
  const all = words(query);
  const typed = all.some((word) => !SMALL.has(word)) ? all.filter((word) => !SMALL.has(word)) : all;
  if (!typed.length) return [];
  const phrase = all.join(" ");
  // First the pages with every word; when there are none, those with all but one.
  let found = scored(entries, typed, phrase, 0);
  if (!found.length && typed.length > 1) found = scored(entries, typed, phrase, 1);
  // Equally good pages keep the order of the menu.
  return found.sort((a, b) => b.score - a.score).slice(0, limit).map(({ hit }) => hit);
}

function scored(entries: HelpSearchEntry[], typed: string[], phrase: string, mayMiss: number): Array<{ score: number; hit: HelpSearchHit }> {
  return entries.flatMap((entry) => {
    const title = words(entry.title), keywords = entry.keywords.flatMap(words), summary = words(entry.summary), text = words(entry.text);
    const headings = entry.headings.map((heading) => ({ ...heading, words: words(heading.text) }));
    let score = 0, missed = 0;
    const perHeading = headings.map(() => 0);
    for (const word of typed) {
      let most = 0;
      [word, ...(SAME[word] ?? [])].forEach((form, index) => {
        const part = index ? 0.6 : 1;
        const inHeadings = headings.map((heading) => best(form, heading.words));
        inHeadings.forEach((value, at) => { perHeading[at] += value * part; });
        const exactOnly = (list: string[]) => list.includes(form) ? 3 : form.length >= 3 && list.some((item) => item.startsWith(form)) ? 2 : 0;
        most = Math.max(most, part * Math.max(best(form, title) * 10, best(form, keywords) * 8, Math.max(0, ...inHeadings) * 5, best(form, summary) * 3, exactOnly(text)));
      });
      if (!most && ++missed > mayMiss) return [];
      score += most;
    }
    if (title.join(" ").includes(phrase)) score += 20;
    else if (typed.every((word) => best(word, title))) score += 12;
    else if (entry.keywords.some((keyword) => words(keyword).join(" ").includes(phrase))) score += 12;
    const top = perHeading.indexOf(Math.max(0, ...perHeading));
    const wanted = perHeading[top] >= typed.length * 2 && !typed.every((word) => best(word, title) >= 2) ? headings[top] : null;
    return [{ score, hit: { path: entry.path, title: entry.title, section: entry.section, line: wanted?.text ?? entry.summary, anchor: wanted?.id ?? null } }];
  });
}

/** The pages that explain a CRM screen ("/dashboard/leads/abc" is "/dashboard/leads/[id]"). */
export function helpForScreen(entries: HelpSearchEntry[], address: string): HelpSearchEntry[] {
  const parts = address.split(/[?#]/)[0].replace(/\/+$/, "").split("/");
  const fits = (screen: string) => { const want = screen.split("/"); return want.length === parts.length && want.every((part, at) => part === parts[at] || /^\[.+\]$/.test(part)); };
  const exact = entries.filter((entry) => entry.screens.includes(parts.join("/")));
  return (exact.length ? exact : entries.filter((entry) => entry.screens.some(fits))).slice(0, 6);
}
