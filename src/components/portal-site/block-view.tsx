"use client";

import { createElement, memo, useMemo, type ComponentType, type HTMLAttributes } from "react";
import { blockDefinition, blockProps, type PortalNode } from "@/lib/portals/blocks";
import { CRM_BLOCKS } from "./crm";
import { usePortalSite } from "./context";
import { CONTENT_BLOCKS } from "./content-blocks";
import { LAYOUT_BLOCKS } from "./layout-blocks";
import { SITE_BLOCKS } from "./site-blocks";
import { WIDGET_BLOCKS } from "./widget-blocks";

/** What a block puts on its own outermost element: its class for its own look, and marks for the builder and motion. */
export type RootAttributes = HTMLAttributes<HTMLElement> & { className: string };
export type BlockProps = {
  node: PortalNode; props: Record<string, any>; root: RootAttributes;
  /** False inside a shared part that is only shown here: the builder then selects the part, not what is in it. */
  editable: boolean;
  /** In the first section: its pictures load at once. */
  eager: boolean;
};
export type Block = ComponentType<BlockProps>;

export const rootAttributes = (node: PortalNode, inBuilder: boolean, editable: boolean, kind: string): RootAttributes => {
  const animation = node.style?.animation;
  return {
    className: `p-node pn-${node.id} ${kind}${node.style?.dark ? " p-dark" : ""}`,
    ...(inBuilder && editable ? { "data-node": node.id } : {}),
    ...(!inBuilder && animation && animation !== "none" ? { "data-anim": animation } : {}),
    ...(node.style?.hover ? { "data-hover": "" } : {}),
  } as RootAttributes;
};

// Looked up when drawn, not when loaded: these files use BlockView themselves.
const ownBlock = (type: string): Block | null => {
  for (const blocks of [LAYOUT_BLOCKS, CONTENT_BLOCKS, WIDGET_BLOCKS, SITE_BLOCKS]) if (Object.prototype.hasOwnProperty.call(blocks, type)) return blocks[type];
  return null;
};

export const BlockView = memo(function BlockView({ node, editable = true, eager = false }: { node: PortalNode; editable?: boolean; eager?: boolean }) {
  const inBuilder = usePortalSite().mode === "builder";
  const props = useMemo(() => blockProps(node), [node]);
  // An existing component is looked up by name, none is made here (createElement, as in common/named-icon.tsx).
  const own = ownBlock(node.type);
  if (own) return createElement(own, { node, props, root: rootAttributes(node, inBuilder, editable, `p-${node.type}`), editable, eager });
  const crm = Object.prototype.hasOwnProperty.call(CRM_BLOCKS, node.type) ? CRM_BLOCKS[node.type] : null;
  return <div {...rootAttributes(node, inBuilder, editable, "p-crm")}>{crm ? createElement(crm, { node }) : <NotThereYet type={node.type} />}</div>;
});

/** Stands in for a block of the CRM that this version can't draw. Visitors never see it. */
function NotThereYet({ type }: { type: string }) {
  const site = usePortalSite(), definition = blockDefinition(type);
  if (site.isReal || !definition) return null;
  return <div className="p-placeholder"><strong>{definition.label}</strong><span>{definition.description}</span></div>;
}

export function Children({ node, editable, eager = false, hint = "Drop blocks here" }: { node: PortalNode; editable: boolean; eager?: boolean; hint?: string }) {
  const inBuilder = usePortalSite().mode === "builder";
  if (!node.children?.length) return inBuilder && editable ? <div className="p-drop-hint" data-empty={node.id}>{hint}</div> : null;
  return node.children.map((child) => <BlockView key={child.id} node={child} editable={editable} eager={eager} />);
}
