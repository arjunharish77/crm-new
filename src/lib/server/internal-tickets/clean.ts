const HALF_CHARACTER = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** What a browser sent, without halves of characters (an emoji cut in two): the database can't keep those. */
export function cleanInput(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return value.replace(HALF_CHARACTER, "");
  if (depth > 30 || !value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => cleanInput(item, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cleanInput(item, depth + 1)]));
}
