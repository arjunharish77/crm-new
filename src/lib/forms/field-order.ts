type Placed = { id: string; tabId?: string; sectionId?: string };

/** A form field moved one place up or down among the fields shown in its own section. */
export function moveFieldInSection<T extends Placed>(fields: T[], tabs: Array<{ id: string }>, sections: Array<{ id: string; tabId?: string }>, id: string, direction: -1 | 1): T[] {
  // The same fallbacks as the canvas: a field without a tab or section sits in the first one.
  const placeOf = (field: Placed) => {
    const tab = field.tabId || tabs[0]?.id || "tab_1";
    return `${tab}|${field.sectionId || sections.find((section) => section.tabId === tab)?.id || "section_1"}`;
  };
  const from = fields.findIndex((field) => field.id === id);
  if (from < 0) return fields;
  const place = placeOf(fields[from]);
  let to = from + direction;
  while (fields[to] && placeOf(fields[to]) !== place) to += direction;
  if (!fields[to]) return fields;
  const next = [...fields];
  [next[from], next[to]] = [next[to], next[from]];
  return next;
}
