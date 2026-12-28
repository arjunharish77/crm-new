"use client";

import { createContext, useContext, useEffect, useState } from "react";
import { useAuth } from "@/providers/auth-provider";
import { sharedGet } from "@/lib/shared-lists";
import { cn } from "@/lib/utils";
import type { PublicTenantBranding } from "@/lib/tenant-branding";
import { BrandLogo, BrandMark } from "./brand-logo";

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

/** `rememberAs`: keeps the workspace named in the address for the rest of the visit (the help centre). */
export function usePublicTenantBranding(rememberAs?: string) {
  const [branding, setBranding] = useState<PublicTenantBranding | null>(null);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    const controller = new AbortController();
    let key = new URLSearchParams(window.location.search).get("workspace");
    if (rememberAs) {
      try {
        if (key) window.sessionStorage.setItem(rememberAs, key);
        else key = window.sessionStorage.getItem(rememberAs);
      } catch { /* storage is off: the standard logo */ }
    }
    fetch(`/api/public/branding${key ? `?workspace=${encodeURIComponent(key)}` : ""}`, { signal: controller.signal })
      .then(response => response.ok ? response.json() : null)
      .then(value => { if (!controller.signal.aborted) setBranding(value?.displayName ? value : null); })
      .catch(() => undefined)
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [rememberAs]);
  return { branding, loading };
}

export function WorkspaceBrand({ compact = false, className }: { compact?: boolean; className?: string }) {
  return <TenantBrand {...useContext(BrandingContext)} compact={compact} className={className} />;
}

export function TenantBrand({ branding, loading = false, compact = false, className }: { branding: PublicTenantBranding | null; loading?: boolean; compact?: boolean; className?: string }) {
  const [failed, setFailed] = useState<string | null>(null);
  const url = compact ? branding?.markUrl || branding?.logoUrl : branding?.logoUrl;
  if (loading) return <span aria-label="Loading workspace branding" className={cn("inline-block h-7 rounded bg-muted motion-safe:animate-pulse", compact ? "w-7" : "w-32", className)} />;
  if (!branding) return compact ? <BrandMark className={className} title="Unnatify" /> : <BrandLogo className={className} />;
  if (url && failed !== url) return (
    // Uploaded rasters use a same-origin, tenant-bound asset route, at their natural aspect ratio.
    // eslint-disable-next-line @next/next/no-img-element
    <img src={url} alt={branding.displayName} onError={() => setFailed(url)} className={cn("block h-7 max-w-full object-contain", compact ? "w-7" : "w-36 object-left", className)} />
  );
  return <span title={branding.displayName} className={cn("inline-flex min-w-0 max-w-full items-center gap-2", className)}>
    <span aria-hidden="true" className="flex size-7 shrink-0 items-center justify-center rounded-md bg-primary/10 text-sm font-semibold text-primary">{branding.displayName.trim().slice(0, 1).toUpperCase()}</span>
    {compact ? <span className="sr-only">{branding.displayName}</span> : <span className="truncate text-base font-semibold">{branding.displayName}</span>}
  </span>;
}
