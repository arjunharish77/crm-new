import type { ChangeSource } from "@/lib/change-source";

// The mark on an automation's draft that says an AI app wrote it, for whom and when. It sits in the saved draft,
// beside the definition. Only the server sets it, from who is saving (never from what they send): a request that
// brings one is ignored, and an AI app can't leave it off. It stays through a person's edits until the draft is
// published or thrown away. Client-safe: no server imports.
export type AiMark = { app: string; forId: string; forName: string; at: string };

const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim().slice(0, 120) : null);

/** The mark of a saved draft, or null. */
export function aiMarkOf(draft: unknown): AiMark | null {
  const raw = (draft as { writtenWithAi?: Partial<AiMark> } | null | undefined)?.writtenWithAi;
  const [app, at] = [text(raw?.app), text(raw?.at)];
  return app && at ? { app, at, forId: text(raw?.forId) ?? "", forName: text(raw?.forName) ?? "somebody" } : null;
}

/** The mark for a save by this caller; null when no AI app made it. */
export function aiMarkFor(user: { id: string; name?: string | null; changeSource?: ChangeSource | null }, now: string): AiMark | null {
  const source = user.changeSource;
  if (source?.kind !== "AI_APP" && source?.kind !== "AI_AGENT") return null;
  return { app: text(source.label) ?? "An AI app", forId: user.id, forName: text(user.name) ?? "somebody", at: now };
}

/** For the version history: a version has a date of its own. On a screen: ai-draft-notice.tsx. */
export const aiMarkNote = (mark: AiMark) => `Written with ${mark.app}, an AI app, for ${mark.forName}.`;
