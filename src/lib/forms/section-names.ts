/** The builder names a new section "Section 1", "Section 2". Someone filling in the form shouldn't
 * see that placeholder as a heading (UI review 23 Dec 2026, S10); a name the author typed is shown. */
export function sectionHeading(label: string | null | undefined): string | null {
  const text = String(label ?? "").trim();
  return !text || /^section\s*\d*$/i.test(text) ? null : text;
}
