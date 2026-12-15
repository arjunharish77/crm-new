"use client";

import { useEffect, useState } from "react";
import { useAuth } from "@/providers/auth-provider";
import { useModuleEnabled } from "@/components/auth/feature-gate";
import {
  NO_COMMUNICATIONS_ACCESS,
  communicationsAccess,
  type CommunicationsAccess,
  type CommunicationsEntitlements,
} from "@/lib/communications-navigation";

// Communications P3 WP-3O: which Communications sections this person may open, from
// GET /api/communications/entitlements (feature keys + their actions; any internal user of the workspace,
// never partners). Asked once per workspace per page load and shared by the navigation and the section
// layout; any error means nothing is shown (the APIs refuse anyway).
let cached: { tenantId: string; entitlements: CommunicationsEntitlements | null } | null = null;
let inflight: { tenantId: string; promise: Promise<CommunicationsEntitlements | null> } | null = null;

function loadEntitlements(tenantId: string): Promise<CommunicationsEntitlements | null> {
  if (cached && cached.tenantId === tenantId) return Promise.resolve(cached.entitlements);
  if (inflight && inflight.tenantId === tenantId) return inflight.promise;
  const promise = fetch("/api/communications/entitlements", { credentials: "same-origin" })
    .then((response) => (response.ok ? response.json() : null))
    .catch(() => null)
    .then((body: CommunicationsEntitlements | null) => {
      cached = { tenantId, entitlements: body && typeof body === "object" ? body : null };
      inflight = null;
      return cached.entitlements;
    });
  inflight = { tenantId, promise };
  return promise;
}

export function useCommunicationsAccess(): { access: CommunicationsAccess; entitlements: CommunicationsEntitlements | null; loaded: boolean } {
  const { user } = useAuth();
  const tenantId = (user as { tenantId?: string | null } | null)?.tenantId ?? null;
  const isPartner = !!(user?.role as { permissions?: { isPartnerRole?: boolean } } | undefined)?.permissions?.isPartnerRole;
  const isTenantAdmin = !!(user as { isTenantAdmin?: boolean } | null)?.isTenantAdmin;
  const marketingEnabled = useModuleEnabled("MARKETING");
  const [state, setState] = useState<{ tenantId: string | null; entitlements: CommunicationsEntitlements | null; loaded: boolean }>(() => (
    cached && cached.tenantId === tenantId ? { tenantId, entitlements: cached.entitlements, loaded: true } : { tenantId, entitlements: null, loaded: false }
  ));
  useEffect(() => {
    if (!tenantId || isPartner) { setState({ tenantId, entitlements: null, loaded: true }); return; }
    let active = true;
    void loadEntitlements(tenantId).then((entitlements) => { if (active) setState({ tenantId, entitlements, loaded: true }); });
    return () => { active = false; };
  }, [tenantId, isPartner]);
  const entitlements = state.tenantId === tenantId ? state.entitlements : null;
  return {
    access: entitlements ? communicationsAccess(entitlements, { isTenantAdmin, marketingEnabled }) : NO_COMMUNICATIONS_ACCESS,
    entitlements,
    loaded: state.loaded && state.tenantId === tenantId,
  };
}
