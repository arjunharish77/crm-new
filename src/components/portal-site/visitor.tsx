"use client";

import { useEffect } from "react";
import type { SitePage } from "@/lib/portals/site-types";
import { SIGN_IN_LINK_PATH, STAFF_PATH } from "@/lib/portals/staff-access";
import { Analytics } from "./analytics";
import { PortalSiteProvider } from "./context";
import { PortalPageView } from "./page-view";
import { rememberArrival } from "./arrival";

/** A page as a visitor sees it, on the portal's own address or in the private preview. */
export function PortalVisitor({ page, base, assetBase }: { page: SitePage; base: string; assetBase?: string }) {
  const isReal = page.mode === "live" || page.mode === "staging";
  useEffect(() => { document.documentElement.lang = page.language; if (isReal && !page.staff) rememberArrival(page.portalId); }, [page.language, page.portalId, page.staff, isReal]);
  const shown = page.document.pages.find((entry) => entry.id === page.pageId);
  // Pages a key leads to, and staff on somebody's part, are nobody's statistics.
  const isLinkPage = !!shown && [SIGN_IN_LINK_PATH, STAFF_PATH].includes(shown.path);
  return (
    <PortalSiteProvider page={page} base={base} assetBase={assetBase}>
      <PortalPageView />
      {page.mode === "live" && !page.staff && !isLinkPage && (shown?.kind === "PUBLIC" || shown?.kind === "LANDING") ? <Analytics /> : null}
    </PortalSiteProvider>
  );
}
