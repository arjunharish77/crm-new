import { z } from "zod";
import { blockDefinition, linkSchema, nodeSchema, type PortalNode } from "./blocks";
import { formSchema, nodeId } from "./forms";
import { ASSET_ID, DEFAULT_THEME, themeSchema } from "./style";
import { LANGUAGE_CODE } from "./text";

// THE page format. A portal is one description: theme, menus, shared parts, pages, forms, translations. The builder,
// the templates and AI apps all write it; one renderer shows it; the server checks it with `documentSchema` whenever
// it is saved, so what is stored is always something the renderer knows. Pure, client-safe.

export const DOCUMENT_FORMAT = 1;
export const MAX_NODES = 4000;
export const MAX_DOCUMENT_BYTES = 3 * 1024 * 1024;
export const MAX_DEPTH = 14;

/** First parts of an address the portal itself uses. */
export const RESERVED_PATHS = new Set(["api", "_next", "start", "signout", "pay", "sign-in-link", "staff-view", "assets", "robots.txt", "sitemap.xml", "favicon.ico", "portal-site", "portal-preview", "portal-upload", "dashboard", "login"]);
const path = z.string().max(120).regex(/^(?:[a-z0-9]+(?:-[a-z0-9]+)*(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)*)?$/, "Use small letters, numbers and - only, such as about-us");
const assetId = z.string().regex(ASSET_ID);

const menuLeaf = z.strictObject({ id: nodeId, label: z.string().trim().min(1).max(80), link: linkSchema, show: z.enum(["always", "signed_in", "signed_out"]).default("always") });
export const menuItemSchema = menuLeaf.extend({ items: z.array(menuLeaf).max(20).optional() });
export type PortalMenuItem = z.infer<typeof menuItemSchema>;

export const PAGE_KINDS = {
  PUBLIC: "Everyone", SIGNED_IN: "Signed-in people only", LANDING: "Landing page (no menu)", SIGN_IN: "Sign-in page", NOT_FOUND: "Page not found",
} as const;
export const pageSchema = z.strictObject({
  id: nodeId, path, title: z.string().trim().min(1).max(160), kind: z.enum(Object.keys(PAGE_KINDS) as [keyof typeof PAGE_KINDS]).default("PUBLIC"),
  /** The last part of the address names one programme or one submission: /programmes/<id>, /application/<id>. */
  param: z.enum(["programme", "submission"]).optional(),
  description: z.string().max(320).optional(), shareImageId: assetId.optional(), noindex: z.boolean().default(false),
  hideHeader: z.boolean().default(false), hideFooter: z.boolean().default(false),
  sections: z.array(nodeSchema).max(200),
});
export type PortalPage = z.infer<typeof pageSchema>;

export const partSchema = z.strictObject({ id: nodeId, name: z.string().trim().min(1).max(80), node: nodeSchema });
export type PortalPart = z.infer<typeof partSchema>;

const documentShape = z.strictObject({
  format: z.literal(DOCUMENT_FORMAT),
  site: z.strictObject({
    title: z.string().trim().min(1).max(120), description: z.string().max(320).optional(), logoId: assetId.optional(), faviconId: assetId.optional(), shareImageId: assetId.optional(),
    privacyPageId: nodeId.optional(), privacyUrl: z.string().max(500).regex(/^https:\/\/[^\s"'<>\\]+$/i).optional(),
    /** Only on pages for everyone, and only after the visitor said yes. */
    analytics: z.strictObject({ ga: z.string().regex(/^G-[A-Z0-9]{4,20}$/, "A Google Analytics ID looks like G-XXXXXXX").optional(), pixel: z.string().regex(/^\d{8,20}$/, "A Meta Pixel ID is a long number").optional() }).default({}),
    /** Extra CSS, cleaned and limited to this portal (custom-css.ts). */
    css: z.string().max(60000).default(""),
  }),
  languages: z.strictObject({ main: z.string().regex(LANGUAGE_CODE), others: z.array(z.string().regex(LANGUAGE_CODE)).max(12).default([]) }),
  theme: themeSchema,
  menus: z.strictObject({ header: z.array(menuItemSchema).max(20), footer: z.array(menuItemSchema).max(40), account: z.array(menuItemSchema).max(20) }),
  headerPartId: nodeId.optional(), footerPartId: nodeId.optional(),
  parts: z.array(partSchema).max(100),
  pages: z.array(pageSchema).min(1).max(200),
  forms: z.array(formSchema).max(30),
  translations: z.record(z.string().regex(LANGUAGE_CODE), z.record(z.string().max(200), z.string().max(30000))).default({}),
});

export function walkNodes(nodes: readonly PortalNode[], visit: (node: PortalNode, depth: number, parent: PortalNode | null) => void, depth = 1, parent: PortalNode | null = null) {
  for (const node of nodes) { visit(node, depth, parent); if (node.children) walkNodes(node.children, visit, depth + 1, node); }
}

export const documentSchema = documentShape.superRefine((document, context) => {
  const issue = (at: PropertyKey[], message: string) => context.addIssue({ code: "custom", path: at, message });
  const unique = (values: string[], at: PropertyKey[], what: string) => { const seen = new Set<string>(); for (const value of values) { if (seen.has(value)) issue(at, `Two ${what} have the same id "${value}"`); seen.add(value); } };
  unique(document.pages.map((page) => page.id), ["pages"], "pages");
  unique(document.parts.map((part) => part.id), ["parts"], "shared parts");
  unique(document.forms.map((form) => form.id), ["forms"], "forms");
  const paths = new Set<string>();
  document.pages.forEach((page, at) => {
    if (RESERVED_PATHS.has(page.path.split("/")[0])) issue(["pages", at, "path"], `"${page.path}" is used by the portal itself; choose another address`);
    if (paths.has(page.path)) issue(["pages", at, "path"], `Two pages have the address "/${page.path}"`);
    paths.add(page.path);
    if (page.param && !page.path) issue(["pages", at, "param"], "The first page can't be a programme or application page");
  });
  if (!document.pages.some((page) => page.path === "" && (page.kind === "PUBLIC" || page.kind === "LANDING"))) issue(["pages"], "One page needs the empty address: the first page everyone sees");
  for (const kind of ["SIGN_IN", "NOT_FOUND"] as const) if (document.pages.filter((page) => page.kind === kind).length > 1) issue(["pages"], kind === "SIGN_IN" ? "There can be one sign-in page only" : "There can be one page for \"not found\" only");
  if (document.languages.others.includes(document.languages.main)) issue(["languages", "others"], "The main language is in the list of other languages too");
  // Node ids are unique in the whole document: styles, translations and remarks hang on them.
  const ids = new Set<string>(); let count = 0;
  const check = (nodes: PortalNode[], at: PropertyKey[]) => walkNodes(nodes, (node, depth, parent) => {
    count += 1;
    if (ids.has(node.id)) issue(at, `Two blocks have the same id "${node.id}"`);
    ids.add(node.id);
    if (depth > MAX_DEPTH) issue(at, `Blocks are nested more than ${MAX_DEPTH} deep`);
    if (!parent && blockDefinition(node.type)?.parents) issue(at, `"${blockDefinition(node.type)!.label}" can't stand on its own`);
  });
  document.pages.forEach((page, at) => check(page.sections, ["pages", at, "sections"]));
  document.parts.forEach((part, at) => check([part.node], ["parts", at, "node"]));
  if (count > MAX_NODES) issue([], `A portal can hold ${MAX_NODES} blocks; this one has ${count}`);
  // A shared part that holds itself, directly or through another, would never end.
  const holds = new Map(document.parts.map((part) => { const inside: string[] = []; walkNodes([part.node], (node) => { if (node.type === "part") inside.push(String(node.props.partId)); }); return [part.id, inside]; }));
  const loops = (id: string, trail: string[]): boolean => trail.includes(id) || (holds.get(id) ?? []).some((next) => loops(next, [...trail, id]));
  document.parts.forEach((part, at) => { if (loops(part.id, [])) issue(["parts", at], `The shared part "${part.name}" holds itself`); });
});
export type PortalDocument = z.infer<typeof documentSchema>;

export type DocumentIssue = { path: string; message: string };
export const issuesOf = (error: z.ZodError): DocumentIssue[] => error.issues.slice(0, 60).map((entry) => ({ path: entry.path.map(String).join("."), message: entry.message }));

export function parseDocument(raw: unknown): { ok: true; document: PortalDocument } | { ok: false; issues: DocumentIssue[] } {
  const checked = documentSchema.safeParse(raw);
  return checked.success ? { ok: true, document: checked.data } : { ok: false, issues: issuesOf(checked.error) };
}

export type PageMatch = { page: PortalPage; param: string | null };
/** The page an address belongs to, and the id at its end for a programme or application page. */
export function matchPage(document: Pick<PortalDocument, "pages">, rawPath: string): PageMatch | null {
  const address = rawPath.replace(/^\/+|\/+$/g, "");
  const exact = document.pages.find((page) => page.path === address && !page.param);
  if (exact) return exact.kind === "NOT_FOUND" ? null : { page: exact, param: null };
  const cut = address.lastIndexOf("/");
  if (cut > 0) {
    const page = document.pages.find((entry) => entry.param && entry.path === address.slice(0, cut)), param = address.slice(cut + 1);
    if (page && /^[A-Za-z0-9_-]{1,64}$/.test(param)) return { page, param };
  }
  const bare = document.pages.find((page) => page.param && page.path === address);
  return bare ? { page: bare, param: null } : null;
}
export const pageOfKind = (document: Pick<PortalDocument, "pages">, kind: PortalPage["kind"]) => document.pages.find((page) => page.kind === kind) ?? null;
/** The first page that holds this kind of block, looking through shared parts too. */
/** The pages by what they are for, so that a block can send somebody to the right one. Ids of pages. */
export type PortalPlaces = { journey: string | null; form: string | null; status: string | null; programme: string | null; programmes: string | null };
export function placesOf(document: Pick<PortalDocument, "pages" | "parts">): PortalPlaces {
  const holds = (page: PortalPage, type: string) => { let found = false; walkNodes(page.sections, (node) => { if (node.type === type) found = true; }); return found; };
  const one = document.pages.filter((page) => page.param === "submission"), form = one.find((page) => holds(page, "submissionForm")) ?? null, status = one.find((page) => holds(page, "submissionStatus")) ?? null;
  return { journey: one.find((page) => holds(page, "journey"))?.id ?? null, form: (form ?? status)?.id ?? null, status: (status ?? form)?.id ?? null, programme: document.pages.find((page) => page.param === "programme")?.id ?? null, programmes: document.pages.find((page) => !page.param && holds(page, "programmeList"))?.id ?? null };
}
export function pageWithBlock(document: Pick<PortalDocument, "pages" | "parts">, type: string): PortalPage | null {
  const has = (nodes: PortalNode[], depth = 0): boolean => nodes.some((node) => node.type === type || (node.type === "part" && depth < 8 && has(document.parts.filter((part) => part.id === node.props.partId).map((part) => part.node), depth + 1)) || (!!node.children && has(node.children, depth)));
  return document.pages.find((page) => has(page.sections)) ?? null;
}
export function allNodes(document: Pick<PortalDocument, "pages" | "parts">): PortalNode[] {
  const out: PortalNode[] = [];
  for (const page of document.pages) walkNodes(page.sections, (node) => out.push(node));
  for (const part of document.parts) walkNodes([part.node], (node) => out.push(node));
  return out;
}
export const emptyTheme = () => structuredClone(DEFAULT_THEME);
