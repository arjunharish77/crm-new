import { createHash } from "crypto";

/** The same content always gives the same text, whatever order the database keeps its keys in. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item ?? null)).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

export const sha256 = (value: unknown) => createHash("sha256").update(stableJson(value), "utf8").digest("hex");
export const payloadHashOf = (tool: string, payload: unknown) => sha256({ tool, payload });
