// The admission session label ("2026-27"). No database imports, so client code can use it.
export const DEFAULT_SESSION = "2026-27";

export function isSessionLabel(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}$/.test(value)) return false;
  const start = Number(value.slice(0, 4)), end = Number(value.slice(5));
  return (start + 1) % 100 === end;
}
