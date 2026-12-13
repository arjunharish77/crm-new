// An edit of a lead or opportunity sends only the fields the person changed, so saving never
// writes back values a colleague has changed since the form opened. If two people change the same
// field, the later save wins (no conflict check). Other objects (activities, tasks) keep sending
// the whole form, as their PATCH endpoints expect, and so does creating a record.
export const PARTIAL_SAVE_OBJECTS = new Set(["lead", "opportunity"]);

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

export function buildRecordSavePayload(input: {
  fields: Array<{ key: string; isCustom?: boolean }>;
  values: Record<string, unknown>;
  baseline: Record<string, unknown>;
  objectName?: string | null;
  recordId?: string | null;
}): Record<string, unknown> {
  const partial = !!input.recordId && PARTIAL_SAVE_OBJECTS.has(String(input.objectName ?? "").toLowerCase());
  const payload: Record<string, unknown> = {};
  const data: Record<string, unknown> = {};
  for (const field of input.fields) {
    if (partial && same(input.values[field.key], input.baseline[field.key])) continue;
    if (field.isCustom) data[field.key] = input.values[field.key];
    else payload[field.key] = input.values[field.key];
  }
  if (Object.keys(data).length > 0) payload.data = data;
  return payload;
}
