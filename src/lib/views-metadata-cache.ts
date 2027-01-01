import { registerSessionCache, sessionCacheScope } from "@/lib/session-cache-registry";

// Shared in-memory cache for the reference/metadata lookups the Views page and its Smart View
// builder fetch repeatedly (users, teams, sales groups, roles, activity/opportunity types...).
// Keys are scoped to the signed-in workspace + person, and the whole cache is cleared on
// sign-out, sign-in and impersonation. A short TTL keeps them fresh enough.
const TTL_MS = 5 * 60 * 1000;
/** For lists that grow by themselves: lead sources and dropdown fields. With sharedGet's own minute, a new value shows within about a minute. */
export const SHORT_AGE_MS = 30 * 1000;

const cache = new Map<string, { data: unknown; expiresAt: number }>();
const inFlight = new Map<string, Promise<unknown>>();

registerSessionCache(() => {
  cache.clear();
  inFlight.clear();
});

const scoped = (key: string) => `${sessionCacheScope()}|${key}`;

export async function fetchCached<T>(key: string, loader: () => Promise<T>, maxAgeMs = TTL_MS): Promise<T> {
  const scopedKey = scoped(key);
  const cached = cache.get(scopedKey);
  if (cached && cached.expiresAt > Date.now()) return cached.data as T;

  const pending = inFlight.get(scopedKey);
  if (pending) return pending as Promise<T>;

  const promise = loader()
    .then((data) => {
      cache.set(scopedKey, { data, expiresAt: Date.now() + maxAgeMs });
      inFlight.delete(scopedKey);
      return data;
    })
    .catch((error) => {
      inFlight.delete(scopedKey);
      throw error;
    });
  inFlight.set(scopedKey, promise);
  return promise;
}

export function invalidateViewsMetadataCache(key?: string) {
  if (key) {
    cache.delete(scoped(key));
    inFlight.delete(scoped(key));
  } else {
    cache.clear();
    inFlight.clear();
  }
}
