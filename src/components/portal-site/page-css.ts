import type { PortalNode } from "@/lib/portals/blocks";
import { cleanPortalCss } from "@/lib/portals/custom-css";
import type { PortalDocument } from "@/lib/portals/document";
import { nodeCss, PHONE_WIDTH, TABLET_WIDTH, themeVariables, type NodeStyle, type StyleValues } from "@/lib/portals/style";

// All CSS of one page that comes from the portal's document: the theme, each block's own look and the portal's own
// CSS. The base look of the blocks is in portal.css. Pure, so it can be tested and runs on the server too.

export const PORTAL_ROOT = ".portal-root";

const SIDE_BY_SIDE = new Set(["columns", "grid"]);

/** Columns go under each other on a small screen, unless that screen has its own number of columns. */
export function effectiveStyle(node: PortalNode): NodeStyle | undefined {
  if (node.type !== "columns") return node.style;
  const stackOn = node.props.stackOn ?? "phone";
  if (stackOn === "tablet") return { ...node.style, tablet: { columns: 1, ...node.style?.tablet } };
  if (stackOn === "phone") return { ...node.style, phone: { columns: 1, ...node.style?.phone } };
  return node.style;
}
const countOf = (columns: StyleValues["columns"]) => columns === undefined ? null : typeof columns === "number" ? columns : columns.length;

/** A block that spans more columns than a small screen has would push the page wider than the screen. */
function spanFixes(node: PortalNode): string {
  if (!SIDE_BY_SIDE.has(node.type) || !node.children?.some((child) => child.style?.base?.span || child.style?.tablet?.span || child.style?.phone?.span)) return "";
  const style = effectiveStyle(node), out: string[] = [];
  const tablet = countOf(style?.tablet?.columns) ?? countOf(style?.base?.columns), phone = countOf(style?.phone?.columns) ?? tablet;
  for (const child of node.children) {
    const onTablet = child.style?.tablet?.span ?? child.style?.base?.span ?? 1, onPhone = child.style?.phone?.span ?? onTablet;
    if (tablet && onTablet > tablet) out.push(`@container portal (max-width:${TABLET_WIDTH}px){${PORTAL_ROOT} .pn-${child.id}{grid-column:1/-1}}`);
    if (phone && onPhone > phone) out.push(`@container portal (max-width:${PHONE_WIDTH}px){${PORTAL_ROOT} .pn-${child.id}{grid-column:1/-1}}`);
  }
  return out.join("");
}

// A block that didn't change is the same object (edit.ts), so its CSS is made once: typing stays quick in the builder.
const made = new WeakMap<PortalNode, { from: string; css: string }>();
function cssOf(node: PortalNode, assetHref: (id: string) => string, from: string): string {
  const known = made.get(node);
  if (known?.from === from) return known.css;
  const css = nodeCss(PORTAL_ROOT, node.id, effectiveStyle(node), assetHref);
  made.set(node, { from, css });
  return css;
}

/** The blocks of these trees and of every shared part they use, each once. */
export function nodesOnPage(document: Pick<PortalDocument, "parts">, roots: readonly PortalNode[]): PortalNode[] {
  const out: PortalNode[] = [], seen = new Set<string>();
  const visit = (node: PortalNode) => {
    if (seen.has(node.id)) return;
    seen.add(node.id); out.push(node);
    if (node.type === "part") { const part = document.parts.find((entry) => entry.id === node.props.partId); if (part) visit(part.node); }
    node.children?.forEach(visit);
  };
  roots.forEach(visit);
  return out;
}

export function fontFaces(document: Pick<PortalDocument, "theme">, assetHref: (id: string) => string): string {
  const fonts = new Set([document.theme.headingFont, document.theme.bodyFont].filter((font) => font.startsWith("asset:")).map((font) => font.slice(6)));
  return [...fonts].map((id) => `@font-face{font-family:"pf-${id}";src:url("${assetHref(id)}");font-weight:100 900;font-display:swap}`).join("");
}

export function portalPageCss(document: PortalDocument, roots: readonly PortalNode[], assetHref: (id: string) => string): string {
  const nodes = nodesOnPage(document, roots), from = assetHref("x");
  const css = [
    fontFaces(document, assetHref), `${PORTAL_ROOT}{${themeVariables(document.theme)}}`,
    ...nodes.map((node) => cssOf(node, assetHref, from)), ...nodes.map(spanFixes), cleanPortalCss(document.site.css, PORTAL_ROOT).css,
  ].join("");
  // It goes into a <style> element: nothing in it may end that element.
  return css.replace(/<\/?/g, "");
}
