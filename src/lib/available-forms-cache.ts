import { sharedGet } from "@/lib/shared-lists";
import { registerSessionCache, sessionCacheScope } from "@/lib/session-cache-registry";

// Contextual forms offered on record pages, by placement. Scoped to the signed-in workspace +
// person and cleared on identity change; a 5-minute TTL lets a form published during the
// session appear without a full reload.
const TTL_MS = 5 * 60 * 1000;
const formsCache = new Map<string, { forms: any[]; expiresAt: number }>();
const formsRequests = new Map<string, Promise<any[]>>();

export function invalidateAvailableForms() {
  formsCache.clear();
  formsRequests.clear();
}

registerSessionCache(invalidateAvailableForms);

export function loadAvailableForms(placement: string): Promise<any[]> {
  const key = `${sessionCacheScope()}|${placement}`;
  const cached = formsCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.forms);

  const pending = formsRequests.get(key);
  if (pending) return pending;

  const request = sharedGet<any>(`/forms/available?placement=${encodeURIComponent(placement)}`)
    .then((data: any) => {
      const forms = Array.isArray(data) ? data : [];
      formsCache.set(key, { forms, expiresAt: Date.now() + TTL_MS });
      return forms;
    })
    .finally(() => {
      formsRequests.delete(key);
    });
  formsRequests.set(key, request);
  return request;
}
