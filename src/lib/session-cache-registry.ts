// Browser in-memory caches outlive sign-out, sign-in and impersonation (those are client
// navigations). Every cache keys its entries by sessionCacheScope() -- right even during the
// render in which the identity changes -- and registers a reset, which AuthProvider calls on
// sign-out and on every identity change so nothing lingers in memory. The sign-in page has no
// AuthProvider, so the next one may start for somebody else: it calls dropOthersCaches first.
let scope = "signed-out";
let keptFor: string | null = null;
const resets = new Set<() => void>();

export function sessionCacheScope(): string {
  return scope;
}

// Called while AuthProvider renders: only records the identity, never notifies anyone.
export function setSessionCacheScope(identity: { tenantId?: string | null; userId?: string | null; impersonating?: boolean }): boolean {
  const next = identity.userId ? `${identity.tenantId || "platform"}:${identity.userId}${identity.impersonating ? ":imp" : ""}` : "signed-out";
  if (next === scope) return false;
  scope = next;
  return true;
}

export function registerSessionCache(reset: () => void): () => void {
  resets.add(reset);
  return () => {
    resets.delete(reset);
  };
}

export function resetSessionCaches(): void {
  keptFor = scope;
  for (const reset of resets) {
    try {
      reset();
    } catch {
      // One broken cache must not keep the others from clearing.
    }
  }
}

/** Once it is known who is signed in: empties the caches when they were filled for another person, workspace or visit. */
export function dropOthersCaches(): void {
  if (keptFor !== null && keptFor !== scope) resetSessionCaches();
  keptFor = scope;
}
