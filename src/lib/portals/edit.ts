import { blockDefinition, newId, type PortalNode } from "./blocks";
import type { PortalDocument, PortalPage } from "./document";

// Changes to a portal's document as plain functions: each takes a document and gives back a new one, untouched parts
// shared. The builder (with undo) and the AI tools use the same ones.

type Tree = PortalNode[];
const mapTree = (nodes: Tree, change: (node: PortalNode) => PortalNode | null): Tree => {
  let same = true;
  const out: Tree = [];
  for (const node of nodes) {
    let next = change(node);
    if (next === node && node.children) { const children = mapTree(node.children, change); if (children !== node.children) next = { ...node, children }; }
    if (next !== node) same = false;
    if (next) out.push(next);
  }
  return same ? nodes : out;
};
/** Runs a change over every tree of the document: all pages and all shared parts. */
function eachTree(document: PortalDocument, change: (nodes: Tree) => Tree): PortalDocument {
  const pages = document.pages.map((page) => { const sections = change(page.sections); return sections === page.sections ? page : { ...page, sections }; });
  const parts = document.parts.map((part) => { const before = [part.node], after = change(before); return after === before || !after[0] ? part : { ...part, node: after[0] }; });
  return { ...document, pages: pages.some((page, at) => page !== document.pages[at]) ? pages : document.pages, parts: parts.some((part, at) => part !== document.parts[at]) ? parts : document.parts };
}

export type NodePlace = { node: PortalNode; parent: PortalNode | null; index: number; pageId: string | null; partId: string | null; trail: PortalNode[] };
export function findNode(document: PortalDocument, id: string): NodePlace | null {
  const search = (nodes: Tree, trail: PortalNode[]): Omit<NodePlace, "pageId" | "partId"> | null => {
    for (const [index, node] of nodes.entries()) {
      if (node.id === id) return { node, parent: trail.at(-1) ?? null, index, trail };
      const inside = node.children && search(node.children, [...trail, node]);
      if (inside) return inside;
    }
    return null;
  };
  for (const page of document.pages) { const found = search(page.sections, []); if (found) return { ...found, pageId: page.id, partId: null }; }
  for (const part of document.parts) { const found = search([part.node], []); if (found) return { ...found, pageId: null, partId: part.id }; }
  return null;
}

export const changeNode = (document: PortalDocument, id: string, change: (node: PortalNode) => PortalNode) => eachTree(document, (nodes) => mapTree(nodes, (node) => node.id === id ? change(node) : node));
export const removeNode = (document: PortalDocument, id: string) => eachTree(document, (nodes) => mapTree(nodes, (node) => node.id === id ? null : node));

export type Place = { pageId: string; index: number } | { parentId: string; index: number };
const put = <T,>(list: readonly T[], index: number, value: T) => { const at = Math.max(0, Math.min(index, list.length)); return [...list.slice(0, at), value, ...list.slice(at)]; };

/** Whether a block may go there, with the reason when it can't. */
export function canPlace(document: PortalDocument, type: string, place: Place): string | null {
  const definition = blockDefinition(type);
  if (!definition) return "Unknown block";
  if ("pageId" in place) return !document.pages.some((page) => page.id === place.pageId) ? "That page isn't there any more" : definition.parents ? `"${definition.label}" can't stand on its own` : null;
  const parent = findNode(document, place.parentId)?.node, holder = parent && blockDefinition(parent.type);
  if (!parent || !holder) return "That block isn't there any more";
  if (!holder.children) return `Nothing can go inside "${holder.label}"`;
  if (Array.isArray(holder.children) && !holder.children.includes(type)) return `"${definition.label}" can't go inside "${holder.label}"`;
  if (definition.parents && !definition.parents.includes(parent.type)) return `"${definition.label}" can't go inside "${holder.label}"`;
  if (type === "section") return "A section can't go inside another block";
  return null;
}
export function insertNode(document: PortalDocument, node: PortalNode, place: Place): PortalDocument {
  if ("pageId" in place) return { ...document, pages: document.pages.map((page) => page.id === place.pageId ? { ...page, sections: put(page.sections, place.index, node) } : page) };
  return changeNode(document, place.parentId, (parent) => ({ ...parent, children: put(parent.children ?? [], place.index, node) }));
}
export function moveNode(document: PortalDocument, id: string, place: Place): PortalDocument {
  const from = findNode(document, id);
  if (!from) return document;
  if ("parentId" in place && (place.parentId === id || findNode(document, place.parentId)?.trail.some((node) => node.id === id))) return document;
  // Taking it out first shifts what comes after it in the same list.
  const sameList = "pageId" in place ? from.pageId === place.pageId && !from.parent : from.parent?.id === place.parentId;
  const index = sameList && from.index < place.index ? place.index - 1 : place.index;
  return insertNode(removeNode(document, id), from.node, { ...place, index });
}

/** A copy with new ids everywhere, links between its own blocks and translations included. */
export function copyNodes(nodes: Tree): { nodes: Tree; ids: Map<string, string> } {
  const ids = new Map<string, string>();
  const rename = (node: PortalNode): PortalNode => { const id = newId(); ids.set(node.id, id); return { ...node, id, ...(node.children ? { children: node.children.map(rename) } : {}) }; };
  const renamed = nodes.map(rename);
  const relink = (value: unknown): unknown => Array.isArray(value) ? value.map(relink) : value && typeof value === "object"
    ? Object.fromEntries(Object.entries(value).map(([key, part]) => [key, key === "nodeId" && typeof part === "string" ? ids.get(part) ?? part : relink(part)])) : value;
  const fix = (node: PortalNode): PortalNode => ({ ...node, props: relink(node.props) as Record<string, unknown>, ...(node.children ? { children: node.children.map(fix) } : {}) });
  return { nodes: renamed.map(fix), ids };
}
function copyTranslations(document: PortalDocument, ids: Map<string, string>): PortalDocument["translations"] {
  return Object.fromEntries(Object.entries(document.translations).map(([language, words]) => {
    const extra: Record<string, string> = {};
    for (const [key, text] of Object.entries(words)) { const cut = key.indexOf("."), next = cut > 0 ? ids.get(key.slice(0, cut)) : undefined; if (next) extra[`${next}${key.slice(cut)}`] = text; }
    return [language, { ...words, ...extra }];
  }));
}
export function duplicateNode(document: PortalDocument, id: string): { document: PortalDocument; id: string } | null {
  const place = findNode(document, id);
  if (!place || (!place.parent && place.partId)) return null;
  const copy = copyNodes([place.node]);
  const next = insertNode({ ...document, translations: copyTranslations(document, copy.ids) }, copy.nodes[0], place.parent ? { parentId: place.parent.id, index: place.index + 1 } : { pageId: place.pageId!, index: place.index + 1 });
  return { document: next, id: copy.nodes[0].id };
}

export function freePath(document: Pick<PortalDocument, "pages">, wanted: string): string {
  const base = wanted.toLowerCase().normalize("NFKD").replace(/[^a-z0-9/]+/g, "-").replace(/-*\/-*/g, "/").replace(/^[-/]+|[-/]+$/g, "").slice(0, 100) || "page";
  const taken = new Set(document.pages.map((page) => page.path));
  if (!taken.has(base)) return base;
  for (let at = 2; ; at += 1) if (!taken.has(`${base}-${at}`)) return `${base}-${at}`;
}
export function addPage(document: PortalDocument, page: Partial<PortalPage> & { title: string }, at = document.pages.length): { document: PortalDocument; id: string } {
  const made: PortalPage = { kind: "PUBLIC", noindex: false, hideHeader: false, hideFooter: false, sections: [], ...page, id: page.id ?? newId(), path: page.path ?? freePath(document, page.title) };
  return { document: { ...document, pages: put(document.pages, at, made) }, id: made.id };
}
export function duplicatePage(document: PortalDocument, id: string): { document: PortalDocument; id: string } | null {
  const at = document.pages.findIndex((page) => page.id === id), page = document.pages[at];
  if (!page) return null;
  const copy = copyNodes(page.sections);
  // A sign-in or "not found" page exists once: its copy is an ordinary page.
  const kind = page.kind === "SIGN_IN" || page.kind === "NOT_FOUND" ? "PUBLIC" : page.kind;
  return addPage({ ...document, translations: copyTranslations(document, copy.ids) }, { ...page, id: newId(), kind, title: `${page.title} (copy)`, path: freePath(document, page.path || page.title), sections: copy.nodes }, at + 1);
}
export const changePage = (document: PortalDocument, id: string, change: Partial<PortalPage>): PortalDocument => ({ ...document, pages: document.pages.map((page) => page.id === id ? { ...page, ...change, id } : page) });
export const removePage = (document: PortalDocument, id: string): PortalDocument => ({ ...document, pages: document.pages.filter((page) => page.id !== id) });

/** Makes a block a shared part and leaves a pointer to it in its place. */
export function shareNode(document: PortalDocument, id: string, name: string): { document: PortalDocument; partId: string } | null {
  const place = findNode(document, id);
  if (!place || place.node.type === "part" || blockDefinition(place.node.type)?.parents || (!place.parent && place.partId)) return null;
  const partId = newId();
  const pointed = changeNode(document, id, () => ({ id: newId(), type: "part", props: { partId } }));
  return { document: { ...pointed, parts: [...pointed.parts, { id: partId, name, node: place.node }] }, partId };
}
/** Puts a copy of the shared part where its pointer is; other places keep the shared one. */
export function unshareNode(document: PortalDocument, id: string): PortalDocument {
  const place = findNode(document, id), part = document.parts.find((entry) => entry.id === place?.node.props.partId);
  if (!place || !part) return document;
  const copy = copyNodes([part.node]);
  return changeNode({ ...document, translations: copyTranslations(document, copy.ids) }, id, () => copy.nodes[0]);
}
