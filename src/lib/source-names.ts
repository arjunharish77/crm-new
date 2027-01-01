import type { UsedBy } from "@/lib/used-by";
import { sourceKey } from "@/lib/source-match";

// Settings › Sources: what the page and the server both know.

export const MAX_SOURCE_NAME = 120;
export type SourceState = "SHOWN" | "HIDDEN" | "JOINED";
export type SourceRow = {
  key: string;
  /** The spelling used most, or the name an admin gave it. */
  name: string;
  state: SourceState;
  leads: number;
  spellings: Array<{ text: string; leads: number }>;
  /** Joined: the source its leads have now. */
  into: { key: string; name: string } | null;
  /** Joined: the leads that still have to change, those in the recycle bin too. Above 0 when a join stopped half way. */
  left: number;
  /** Its most recent join, while that can still be undone. */
  undo: { joinId: string; leads: number } | null;
};
export type SourceJoinPreview = { from: string; into: string; leads: number; away: number; uses: UsedBy };
/** One press works for a while and then answers; `left` leads are still to do, so ask again. */
export type SourceJoinProgress = { joinId: string; changed: number; left: number };

const strings = (value: unknown): string[] =>
  typeof value === "string" ? [value, ...value.split(",")] : Array.isArray(value) ? value.flatMap(strings) : value && typeof value === "object" ? Object.values(value).flatMap(strings) : [];

/** Whether a piece of a setting (a condition, or one named value) has this source in it. */
export function pieceNamesSource(piece: string, key: string): boolean {
  let value: unknown = piece;
  try { value = JSON.parse(piece.trimStart().startsWith("{") ? piece : `{${piece}}`); } catch { value = [...piece.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((match) => match[1]); }
  return strings(value).some((text) => sourceKey(text) === sourceKey(key));
}
