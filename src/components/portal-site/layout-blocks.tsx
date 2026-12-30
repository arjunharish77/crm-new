"use client";

import { portalPlainText } from "@/lib/portals/html";
import type { PortalNode } from "@/lib/portals/blocks";
import { usePortalSite } from "./context";
import { Children, type Block } from "./block-view";
import { PortalLink } from "./link";

const Section: Block = ({ node, props, root, editable, eager }) => (
  <section {...root} id={props.anchor || undefined} data-width={props.width}><div className="p-section-in"><Children node={node} editable={editable} eager={eager} /></div></section>
);
const Holder: Block = ({ node, root, editable, eager }) => <div {...root}><Children node={node} editable={editable} eager={eager} /></div>;

/** The first words in a box, to name the link that covers it. */
function firstWords(node: PortalNode, t: (key: string, original: string) => string): string {
  for (const child of node.children ?? []) {
    const own = child.type === "heading" ? t(`${child.id}.text`, String(child.props.text ?? "")) : child.type === "text" ? portalPlainText(t(`${child.id}.html`, String(child.props.html ?? ""))).slice(0, 120) : firstWords(child, t);
    if (own) return own;
  }
  return "";
}
const Box: Block = ({ node, props, root, editable, eager }) => {
  const site = usePortalSite();
  // The link lies over the whole box instead of around it, so a button inside still works on its own.
  return (
    <div {...root}>
      {props.link ? <PortalLink link={props.link} className="p-box-link" aria-label={firstWords(node, site.t) || node.name || site.t("ui.open", "Open")} /> : null}
      <Children node={node} editable={editable} eager={eager} />
    </div>
  );
};
const Spacer: Block = ({ props, root }) => <div {...root} style={{ blockSize: Number(props.size) || 0 }} aria-hidden="true" />;
const Divider: Block = ({ root }) => <hr {...root} />;

export const LAYOUT_BLOCKS: Record<string, Block> = { section: Section, columns: Holder, grid: Holder, row: Holder, box: Box, spacer: Spacer, divider: Divider };
