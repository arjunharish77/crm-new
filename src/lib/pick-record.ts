// Admin tools that act on one real record (test an automation, simulate distribution) pick it
// with the searchable RecordPicker, then load the full record by id.
export type SimulatableEntity = "LEAD" | "OPPORTUNITY";
export function pickerEntity(entityType: SimulatableEntity): "lead" | "opportunity" {
    return entityType === "OPPORTUNITY" ? "opportunity" : "lead";
}
export function recordApiPath(entityType: SimulatableEntity, id: string): string {
    return `/${entityType === "OPPORTUNITY" ? "opportunities" : "leads"}/${encodeURIComponent(id)}`;
}
