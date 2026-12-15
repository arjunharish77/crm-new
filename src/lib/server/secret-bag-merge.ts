// G5 §3.6 "kept value" protocol for secret bags (a JSON object of named secrets, e.g. a messaging
// connector's secretConfig or the AI provider's secretConfig). Screens only ever see each saved key
// as SECRET_BAG_KEPT ("********"), so a save must never write that marker over the real value.
//
// A save is merged into the stored bag, key by key:
//   - key absent from the input       -> the stored value is kept;
//   - value exactly "********"        -> the stored value is kept; no stored value -> refused;
//   - value null                      -> the key is removed;
//   - value "" (when emptyMeans=keep) -> treated like absent (the AI screen's "leave blank to keep");
//   - any other value                 -> new or replaced, sealed by the caller.
// `{}` or no input changes nothing. Errors carry the key name only, never a value.
import { SECRET_BAG_KEPT } from "@/lib/secret-bag";

export { SECRET_BAG_KEPT };

export class SecretBagKeptError extends Error {
  constructor(code: "SECRET_KEPT_MISSING" | "SECRET_KEPT_UNREADABLE", readonly key: string) {
    super(code);
    this.name = "SecretBagKeptError";
  }
}

export type SecretBagMerge = {
  /** false: nothing changes, keep the stored bag as it is (no re-seal). */
  changed: boolean;
  /** The full bag to seal and store when `changed` (may be empty: every key removed). */
  bag: Record<string, unknown>;
  /** Key names that were added, replaced or removed (for CREDENTIAL_CHANGED; names only). */
  changedKeys: string[];
};

export function mergeSecretBag(
  input: unknown,
  openStored: () => Record<string, unknown>,
  options: { emptyMeans?: "keep" | "value" } = {},
): SecretBagMerge {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { changed: false, bag: {}, changedKeys: [] };
  const entries = Object.entries(input as Record<string, unknown>).filter(([, value]) => value !== undefined && !(options.emptyMeans === "keep" && value === ""));
  if (entries.length === 0) return { changed: false, bag: {}, changedKeys: [] };

  let stored: Record<string, unknown> | null = null;
  let unreadable = false;
  try {
    const opened = openStored();
    stored = opened && typeof opened === "object" && !Array.isArray(opened) ? opened : {};
  } catch {
    unreadable = true; // the crypto module records the failure
  }
  const kept = entries.filter(([, value]) => value === SECRET_BAG_KEPT).map(([key]) => key);
  if (unreadable && kept.length) throw new SecretBagKeptError("SECRET_KEPT_UNREADABLE", kept[0]);
  const base: Record<string, unknown> = { ...(stored ?? {}) };
  for (const key of kept) {
    if (!Object.prototype.hasOwnProperty.call(base, key)) throw new SecretBagKeptError("SECRET_KEPT_MISSING", key);
  }

  const changedKeys: string[] = [];
  const next: Record<string, unknown> = unreadable ? {} : base; // an unreadable bag can only be replaced
  for (const [key, value] of entries) {
    if (value === SECRET_BAG_KEPT) continue;
    if (value === null) {
      if (Object.prototype.hasOwnProperty.call(next, key)) changedKeys.push(key);
      delete next[key];
      continue;
    }
    if (JSON.stringify(next[key]) !== JSON.stringify(value)) changedKeys.push(key);
    next[key] = value;
  }
  return { changed: unreadable || changedKeys.length > 0, bag: next, changedKeys };
}
