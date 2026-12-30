"use client";

import type { ReactNode } from "react";
import type { PortalLinkTarget } from "@/lib/portals/blocks";
import { usePortalSite } from "./context";

/** The element a pop-up is opened by. */
export const popupElementId = (nodeId: string) => `p-popup-${nodeId}`;
export function openPortalPopup(nodeId: string) {
  const popup = document.getElementById(popupElementId(nodeId));
  if (popup instanceof HTMLDialogElement && !popup.open) popup.showModal();
}

type LinkProps = { link: PortalLinkTarget | undefined; className?: string; children?: ReactNode; "aria-label"?: string } & { [data: `data-${string}`]: string | undefined };

/** A link of a portal page, wherever it goes. Without a target it is plain text. */
export function PortalLink({ link, children, ...rest }: LinkProps) {
  const site = usePortalSite();
  if (link?.to === "popup") return <button type="button" aria-haspopup="dialog" {...rest} onClick={() => openPortalPopup(link.nodeId)}>{children}</button>;
  const href = site.linkHref(link);
  if (!href) return <span {...rest}>{children}</span>;
  const newTab = link?.to === "url" && link.newTab;
  const here = link?.to === "page" && link.pageId === site.pageId && !link.anchor;
  return (
    <a href={href} {...rest} {...(newTab ? { target: "_blank", rel: "noopener noreferrer" } : {})} aria-current={here ? "page" : undefined}>
      {children}
      {newTab && !rest["aria-label"] ? <span className="p-hidden-text"> {site.t("ui.newTab", "(opens in a new tab)")}</span> : null}
    </a>
  );
}
