"use client";

import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";
import type { PublicTenantBranding } from "@/lib/tenant-branding";
import { BrandLogo, BrandMark } from "./brand-logo";

// The logo as pages without a sign-in show it. The signed-in person's own (workspace-brand.tsx) is apart, so that a public
// form or the help centre brings nothing of the sign-in state.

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
