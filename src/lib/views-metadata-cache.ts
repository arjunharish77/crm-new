import { CancelledError } from "@tanstack/react-query";
import { keptAnswers, keptKey } from "@/lib/own-changes";

// The workspace's setup under a name of its own, for lists that are put together from an answer (users, teams, sales
// groups, roles, types...). Kept with everything else this tab has read (own-changes.ts): for this person only, gone on
// sign-out, sign-in and impersonation and after a change to the setup.
const TTL_MS = 5 * 60 * 1000;
/** For lists that grow by themselves: lead sources and dropdown fields. With sharedGet's own minute, a new value shows within about a minute. */
export const SHORT_AGE_MS = 30 * 1000;

export async function fetchCached<T>(key: string, loader: () => Promise<T>, maxAgeMs = TTL_MS): Promise<T> {
  const queryKey = keptKey("named", key);
  for (;;) {
    try {
      return await keptAnswers().fetchQuery({ queryKey, queryFn: async () => (await loader()) ?? null, staleTime: maxAgeMs, meta: { setup: true }, structuralSharing: false }) as T;
    } catch (error) {
      // The setup was changed while this was on its way (own-changes.ts): asked again, unless it is for somebody else by now.
      if (!(error instanceof CancelledError) || keptKey("named", key).join() !== queryKey.join()) throw error;
    }
  }
}

export function invalidateViewsMetadataCache(key?: string) {
  const [scope, access, kind, name] = keptKey("named", key ?? "");
  keptAnswers().removeQueries({ queryKey: key ? [scope, access, kind, name] : [scope, access, kind] });
}
