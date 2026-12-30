"use client";

import "./portal.css";
import { useMemo, useRef } from "react";
import type { PortalNode } from "@/lib/portals/blocks";
import { allNodes, type PortalDocument } from "@/lib/portals/document";
import { linksOf } from "@/lib/portals/problems";
import { isRightToLeft } from "@/lib/portals/text";
import { BlockView } from "./block-view";
import { BuilderViewContext, type BuilderView } from "./builder-view";
import { usePortalSite } from "./context";
import { StaffBar } from "./crm/staff";
import { nodesOnPage, portalPageCss } from "./page-css";
import { usePageMotion } from "./page-motion";

export type PortalPageBuilder = BuilderView & {
  /** The document as it is this moment. The provider may keep an older one as long as only blocks changed, so that a
      letter typed in one block doesn't draw all the others again. */
  document: PortalDocument;
  /** Shows this shared part instead of a page. */
  partId?: string | null;
};

const NO_NODES: PortalNode[] = [];

/** Pop-ups that are opened from this page but stand on another one. */
function popupsFromElsewhere(document: PortalDocument, roots: PortalNode[]): PortalNode[] {
  const here = nodesOnPage(document, roots), known = new Set(here.map((node) => node.id));
  const wanted = new Set([...here.flatMap((node) => linksOf(node.props)), ...linksOf(document.menus)].flatMap((link) => link.to === "popup" && !known.has(link.nodeId) ? [link.nodeId] : []));
  return wanted.size ? allNodes(document).filter((node) => node.type === "popup" && wanted.has(node.id)) : NO_NODES;
}

/**
 * One page of a portal: its header, sections and footer with everything they need to look right. Goes inside
 * <PortalSiteProvider>. Drawn on the server and then taken over by the browser; `builder` is for the builder only.
 */
export function PortalPageView({ builder }: { builder?: PortalPageBuilder }) {
  const site = usePortalSite(), root = useRef<HTMLDivElement>(null);
  const document = builder?.document ?? site.document, inBuilder = site.mode === "builder";
  const page = document.pages.find((entry) => entry.id === site.pageId) ?? null;
  const partNode = (id: string | null | undefined) => id ? document.parts.find((part) => part.id === id)?.node ?? null : null;
  const alone = builder?.partId ? partNode(builder.partId) : null;
  const header = alone || !page || page.hideHeader || page.kind === "LANDING" ? null : partNode(document.headerPartId);
  const footer = alone || !page || page.hideFooter ? null : partNode(document.footerPartId);
  const sections = alone ? NO_NODES : page?.sections ?? NO_NODES;
  const { css, popups } = useMemo(() => {
    const roots = [header, ...(alone ? [alone] : sections), footer].filter((node): node is PortalNode => !!node);
    const popups = inBuilder ? NO_NODES : popupsFromElsewhere(document, roots);
    return { css: portalPageCss(document, [...roots, ...popups], site.assetHref), popups };
  }, [document, header, footer, alone, sections, inBuilder, site.assetHref]);
  usePageMotion(root, !inBuilder, site.pageId);
  return (
    <BuilderViewContext.Provider value={builder ?? null}>
      <div
        ref={root} className="portal-root" lang={site.language} dir={isRightToLeft(site.language) ? "rtl" : "ltr"} data-fields={document.theme.fields.look} data-page={page?.id}
        data-site={inBuilder ? undefined : ""} data-builder={inBuilder ? "" : undefined}
      >
        {/* Only checked values and cleaned CSS (page-css.ts). */}
        <style dangerouslySetInnerHTML={{ __html: css }} />
        {inBuilder ? null : <a className="p-skip" href="#p-main">{site.t("ui.skip", "Skip to the content")}</a>}
        {site.staff ? <StaffBar /> : null}
        {site.mode === "staging" ? <div className="p-testbar" role="note"><strong>{site.t("ui.test", "Test")}</strong><span>{site.t("ui.testText", "This is the test version. What you send in here isn't real.")}</span></div> : null}
        {header ? <header className="p-frame" data-frame="header"><BlockView node={header} editable={false} eager /></header> : null}
        <main id={inBuilder ? undefined : "p-main"} className="p-main" tabIndex={inBuilder ? undefined : -1}>
          {alone ? <BlockView node={alone} eager /> : null}
          {sections.map((node, at) => <BlockView key={node.id} node={node} eager={at === 0} />)}
          {inBuilder && !alone && !sections.length ? <div className="p-drop-hint" data-empty-page="">Drop a section here, or press one in the list on the left</div> : null}
          {popups.map((node) => <BlockView key={node.id} node={node} editable={false} />)}
        </main>
        {footer ? <footer className="p-frame" data-frame="footer"><BlockView node={footer} editable={false} /></footer> : null}
      </div>
    </BuilderViewContext.Provider>
  );
}
