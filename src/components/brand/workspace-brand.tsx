"use client";

import { createContext, useContext, useEffect, useState } from "react";
import { useAuth } from "@/providers/auth-provider";
import { sharedGet } from "@/lib/shared-lists";
import type { PublicTenantBranding } from "@/lib/tenant-branding";
import { TenantBrand } from "./tenant-brand";

const BrandingContext = createContext<{ branding: PublicTenantBranding | null; loading: boolean }>({ branding: null, loading: false });

export function WorkspaceBrandingProvider({ children }: { children: React.ReactNode }) {
  const { user } = useAuth();
  const scope = user?.tenantId ? `${user.id}:${user.tenantId}` : "";
  const [state, setState] = useState<{ scope: string; branding: PublicTenantBranding | null }>({ scope: "", branding: null });
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const refresh = () => setVersion(value => value + 1);
    window.addEventListener("unnatify:branding-updated", refresh);
    return () => window.removeEventListener("unnatify:branding-updated", refresh);
  }, []);
  useEffect(() => {
    if (!scope) return;
    let gone = false;
    // After a change to the branding (version), the server's own answer.
    sharedGet<PublicTenantBranding | null>("/branding", { fresh: version > 0 })
      .then(branding => { if (!gone) setState({ scope, branding: branding?.displayName ? branding : null }); }) // no name: the standard logo, never a crash of the whole page
      .catch(() => { if (!gone) setState({ scope, branding: null }); });
    return () => { gone = true; };
  }, [scope, version]);
  // Never render the previous workspace's logo while a different user/tenant is loading.
  const value = { branding: scope && state.scope === scope ? state.branding : null, loading: !!scope && state.scope !== scope };
  return <BrandingContext.Provider value={value}>{children}</BrandingContext.Provider>;
}

/** The signed-in person's workspace, for a link to a page that shows its logo without a sign-in. */
export const useWorkspaceBranding = () => useContext(BrandingContext).branding;

export function WorkspaceBrand({ compact = false, className }: { compact?: boolean; className?: string }) {
  return <TenantBrand {...useContext(BrandingContext)} compact={compact} className={className} />;
}
