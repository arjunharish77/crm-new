"use client";

import { useEffect, useState } from "react";
import { useAuth } from "@/providers/auth-provider";
import { useModuleEnabled } from "@/components/auth/feature-gate";
import { fetchOrHanded } from "@/lib/handed-answers";
import { registerSessionCache, sessionCacheScope } from "@/lib/session-cache-registry";
import { START_UP_PATHS } from "@/lib/start-up-paths";
import {
  NO_COMMUNICATIONS_ACCESS,
  communicationsAccess,
  type CommunicationsAccess,
  type CommunicationsEntitlements,
} from "@/lib/communications-navigation";

// Communications P3 WP-3O: which Communications sections this person may open, from
// GET /api/communications/entitlements (feature keys + their actions; any internal user of the workspace,
// never partners). Asked once per person per page load and shared by the navigation and the section
// layout; any error means nothing is shown (the APIs refuse anyway).
// The answer names what THIS person may do, so it is kept per workspace and person (the session
// scope, which also changes when impersonation starts or ends) and dropped on sign-out. A request
// that fails outright (no network, a server error) isn't kept, so the next page asks again.
let cached: { scope: string; entitlements: CommunicationsEntitlements | null } | null = null;
let inflight: { scope: string; promise: Promise<CommunicationsEntitlements | null> } | null = null;
registerSessionCache(() => { cached = null; inflight = null; });

export function loadCommunicationsEntitlements(): Promise<CommunicationsEntitlements | null> {
  const scope = sessionCacheScope();
  if (cached && cached.scope === scope) return Promise.resolve(cached.entitlements);
  if (inflight && inflight.scope === scope) return inflight.promise;
  const promise: Promise<CommunicationsEntitlements | null> = fetchOrHanded(START_UP_PATHS.communications)
    .then(async (response) => {
      const body: unknown = response.ok ? await response.json() : null;
      const entitlements = body && typeof body === "object" ? body as CommunicationsEntitlements : null;
      // An answer that arrives after the person changed is not kept for the next one.
      if (response.status < 500 && sessionCacheScope() === scope) cached = { scope, entitlements };
      return entitlements;
    })
    .catch(() => null)
    .finally(() => { if (inflight?.promise === promise) inflight = null; });
  inflight = { scope, promise };
  return promise;
}

export function useCommunicationsAccess(): { access: CommunicationsAccess; entitlements: CommunicationsEntitlements | null; loaded: boolean } {
  const { user } = useAuth();
  const tenantId = (user as { tenantId?: string | null } | null)?.tenantId ?? null;
  const isPartner = !!(user?.role as { permissions?: { isPartnerRole?: boolean } } | undefined)?.permissions?.isPartnerRole;
  const isTenantAdmin = !!(user as { isTenantAdmin?: boolean } | null)?.isTenantAdmin;
  const marketingEnabled = useModuleEnabled("MARKETING");
  // AuthProvider sets the scope while it renders, so it already names this person here.
  const scope = sessionCacheScope();
  const [state, setState] = useState<{ scope: string; entitlements: CommunicationsEntitlements | null; loaded: boolean }>(() => (
    cached && cached.scope === scope ? { scope, entitlements: cached.entitlements, loaded: true } : { scope, entitlements: null, loaded: false }
  ));
  useEffect(() => {
    if (!tenantId || isPartner) { setState({ scope, entitlements: null, loaded: true }); return; }
    let active = true;
    void loadCommunicationsEntitlements().then((entitlements) => { if (active) setState({ scope, entitlements, loaded: true }); });
    return () => { active = false; };
  }, [scope, tenantId, isPartner]);
  const entitlements = state.scope === scope ? state.entitlements : null;
  return {
    access: entitlements ? communicationsAccess(entitlements, { isTenantAdmin, marketingEnabled }) : NO_COMMUNICATIONS_ACCESS,
    entitlements,
    loaded: state.loaded && state.scope === scope,
  };
}
