export type MentionPerson = { id: string; name: string };

/** The "@…" being typed just before the caret, or null when there isn't one. */
export function mentionQuery(text: string, caret: number): { start: number; query: string } | null {
  const match = /(^|[\s(])@([^\s@][^@\n]{0,30}|)$/.exec(text.slice(0, caret));
  if (!match) return null;
  return { start: caret - match[2].length - 1, query: match[2] };
}

/** People whose name has a word (or the whole name) starting with what was typed. */
export function matchingPeople(people: MentionPerson[], query: string, limit = 6): MentionPerson[] {
  const wanted = query.trim().toLowerCase();
  return people
    .filter((person) => !wanted || person.name.toLowerCase().startsWith(wanted) || person.name.toLowerCase().split(/\s+/).some((word) => word.startsWith(wanted)))
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, limit);
}

export function insertMention(text: string, start: number, caret: number, person: MentionPerson): { text: string; caret: number } {
  const after = text.slice(caret);
  const inserted = `@${person.name}${/^\s/.test(after) ? "" : " "}`;
  return { text: text.slice(0, start) + inserted + after, caret: start + inserted.length };
}

/** Who a note mentions: everyone whose full name follows an "@". The longest name wins ("@Priya Nair" isn't also "Priya"). */
export function mentionedIds(text: string, people: MentionPerson[]): string[] {
  const names = [...new Set(people.map((person) => person.name.trim()).filter(Boolean))].sort((a, b) => b.length - a.length);
  const found = new Set<string>();
  for (let at = text.indexOf("@"); at >= 0; at = text.indexOf("@", at + 1)) {
    if (at > 0 && !/[\s(]/.test(text[at - 1])) continue;
    const rest = text.slice(at + 1).toLowerCase();
    const name = names.find((candidate) => rest.startsWith(candidate.toLowerCase()) && !/[\p{L}\p{N}]/u.test(rest[candidate.length] ?? ""));
    if (name) for (const person of people) if (person.name.trim() === name) found.add(person.id);
  }
  return [...found];
}
