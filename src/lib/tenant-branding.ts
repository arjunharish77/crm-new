export const BRAND_IMAGE_MAX_BYTES = 2 * 1024 * 1024;
export const BRAND_IMAGE_ACCEPT = "image/png,image/jpeg,image/webp";
export type BrandAssetKind = "logo" | "mark";
export type DomainState = "NONE" | "PENDING" | "DNS_VERIFIED" | "ACTIVE";

export type PublicTenantBranding = {
  publicKey: string;
  displayName: string;
  logoUrl: string | null;
  markUrl: string | null;
  revision: number;
  customDomain: boolean;
};

export type WorkspaceBranding = {
  publicKey: string | null;
  displayName: string;
  logoUrl: string | null;
  markUrl: string | null;
  revision: number;
  signInUrl: string | null;
  platformUrl: string;
  domain: null | {
    hostname: string;
    state: Exclude<DomainState, "NONE">;
    checkedAt: string | null;
    error: string | null;
    dns: Array<{ type: "CNAME" | "TXT"; name: string; value: string }>;
  };
  infrastructureEnabled: boolean;
};

export const DOMAIN_STATE_LABELS: Record<DomainState, string> = {
  NONE: "Not connected",
  PENDING: "DNS setup needed",
  DNS_VERIFIED: "DNS verified · HTTPS pending",
  ACTIVE: "Connected",
};

export function brandedAuthPath(path: "/login" | "/forgot-password", branding: PublicTenantBranding | null) {
  return branding && !branding.customDomain ? `${path}?workspace=${encodeURIComponent(branding.publicKey)}` : path;
}
