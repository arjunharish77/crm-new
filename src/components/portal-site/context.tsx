"use client";

import { createContext, useContext, useMemo, type ReactNode } from "react";
import { dayIn } from "@/lib/booking/times";
import type { PortalLinkTarget } from "@/lib/portals/blocks";
import type { SitePage } from "@/lib/portals/site-types";
import { saidIn, type Said } from "@/lib/portals/said-words";
import { translator, type Translate } from "@/lib/portals/text";

// What every block of a portal page can use: the page's data, the wording in the visitor's language, and where
// links go. Addresses differ per place: on the portal's own host they start at "/", in the private preview at
// "/portal-preview/<token>/", and in the builder nothing goes anywhere.

export type PortalSite = SitePage & {
  /** Start of every address on this portal, without a slash at its end ("" on its own host). */
  base: string;
  /** False in the builder and the preview: buttons show, nothing is sent. */
  isReal: boolean;
  t: Translate;
  /** The day it is now by the workspace's clock, as the server counts it too. */
  today: () => string;
  /** Something the portal says (a problem, where it stands) in the visitor's language: looked up by the words. */
  said: Said;
  pageHref: (pageId: string, param?: string | null, anchor?: string) => string;
  assetHref: (assetId: string) => string;
  linkHref: (link: PortalLinkTarget | undefined) => string | null;
};
const SiteContext = createContext<PortalSite | null>(null);

export function PortalSiteProvider({ page, base, assetBase, children }: { page: SitePage; base: string; assetBase?: string; children: ReactNode }) {
  const site = useMemo<PortalSite>(() => {
    const isReal = page.mode === "live" || page.mode === "staging";
    const pageHref: PortalSite["pageHref"] = (pageId, param, anchor) => {
      const target = page.document.pages.find((entry) => entry.id === pageId);
      return `${base}/${[target?.path, param].filter(Boolean).join("/")}${anchor ? `#${anchor}` : ""}`;
    };
    const assetHref = (assetId: string) => `${assetBase ?? `${base}/assets`}/${assetId}`;
    const signIn = page.document.pages.find((entry) => entry.kind === "SIGN_IN");
    const account = page.document.pages.find((entry) => entry.kind === "SIGNED_IN" && !entry.param);
    const linkHref: PortalSite["linkHref"] = (link) => {
      if (!link) return null;
      switch (link.to) {
        case "page": return pageHref(link.pageId, null, link.anchor);
        case "url": return link.url;
        case "email": return `mailto:${link.email}`;
        case "phone": return `tel:${link.phone.replace(/[^\d+]/g, "")}`;
        case "anchor": return `#${link.anchor}`;
        case "file": return assetHref(link.assetId);
        case "start": return `${base}/start${link.formId ? `?form=${encodeURIComponent(link.formId)}` : ""}`;
        case "signin": return page.account && account ? pageHref(account.id) : signIn ? pageHref(signIn.id) : null;
        case "signout": return `${base}/signout`;
        default: return null;
      }
    };
    return { ...page, base, isReal, today: () => dayIn(Date.now(), page.timeZone), t: translator(page.document.translations, page.language), said: saidIn(page.document.translations[page.language]), pageHref, assetHref, linkHref };
  }, [page, base, assetBase]);
  return <SiteContext.Provider value={site}>{children}</SiteContext.Provider>;
}
export function usePortalSite(): PortalSite {
  const site = useContext(SiteContext);
  if (!site) throw new Error("usePortalSite needs a PortalSiteProvider");
  return site;
}

export class PortalCallError extends Error { constructor(message: string, public status: number, public code: string | null, public fields: Record<string, string> = {}, /** The whole answer, for a caller that knows more of it. */ public answer: unknown = null) { super(message); } }
/** A call to the portal's own API. Only on the portal's host: the preview and the builder never send anything. */
export async function portalCall<T>(path: string, options: { method?: string; body?: unknown; form?: FormData; signal?: AbortSignal } = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api/portal/${path}`, {
      method: options.method ?? (options.body !== undefined || options.form ? "POST" : "GET"), credentials: "same-origin", signal: options.signal,
      headers: options.form ? undefined : { "Content-Type": "application/json" }, body: options.form ?? (options.body !== undefined ? JSON.stringify(options.body) : undefined),
    });
  } catch (error) { if ((error as Error).name === "AbortError") throw error; throw new PortalCallError("We can't reach the page's server. Check your connection and try again.", 0, null); }
  const answer = await response.json().catch(() => null);
  if (!response.ok) throw new PortalCallError(answer?.message || "Something went wrong. Try again.", response.status, answer?.code ?? null, answer?.fields ?? {}, answer);
  return answer as T;
}
