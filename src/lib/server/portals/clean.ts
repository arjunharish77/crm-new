import { createHash } from "node:crypto";
import { parseDocument, walkNodes, type PortalDocument } from "@/lib/portals/document";
import { cleanPortalHtml } from "@/lib/portals/html";
import { cleanPortalCss } from "@/lib/portals/custom-css";
import { MAX_DOCUMENT_BYTES } from "@/lib/portals/document";
import { PortalError } from "./errors";

// What anybody writes for a portal (the builder, a template, an AI app) goes through here before it is kept: the
// format is checked, and formatted text, HTML and CSS come out with only what is allowed in them.

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
/** Object keys in one order, so the same document always has the same hash (the database reorders them). */
function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().filter((key) => (value as Record<string, unknown>)[key] !== undefined).map((key) => [key, ordered((value as Record<string, unknown>)[key])]));
}
export const documentHash = (document: PortalDocument) => createHash("sha256").update(JSON.stringify(ordered(document))).digest("hex");

export function cleanDocument(raw: unknown): PortalDocument {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new PortalError("This isn't a portal's page format.", 422, { code: "DOCUMENT_INVALID", extra: { issues: [{ path: "", message: "Send the whole document." }] } });
  if (jsonBytes(raw) > MAX_DOCUMENT_BYTES) throw new PortalError("This portal has grown too large to save. Split it into two portals, or take out large blocks of HTML.", 413, { code: "DOCUMENT_TOO_LARGE" });
  const checked = parseDocument(raw);
  if (!checked.ok) throw new PortalError(checked.issues[0]?.message ?? "This can't be saved.", 422, { code: "DOCUMENT_INVALID", extra: { issues: checked.issues } });
  const document = structuredClone(checked.document), kinds = new Map<string, "text" | "html">();
  const visit = (node: { id: string; type: string; props: Record<string, unknown> }) => {
    if ((node.type !== "text" && node.type !== "html") || typeof node.props.html !== "string") return;
    kinds.set(node.id, node.type);
    node.props.html = cleanPortalHtml(node.props.html, node.type);
  };
  for (const page of document.pages) walkNodes(page.sections, visit);
  for (const part of document.parts) walkNodes([part.node], visit);
  // A translation of formatted text is formatted text too.
  for (const texts of Object.values(document.translations)) {
    for (const [key, value] of Object.entries(texts)) if (/\.html$/.test(key)) texts[key] = cleanPortalHtml(value, kinds.get(key.split(".").at(-2) ?? "") ?? "text");
  }
  // The CSS stays as it was written, for whoever edits it; it is cleaned again wherever it is used (custom-css.ts).
  if (document.site.css && !cleanPortalCss(document.site.css).css) document.site.css = "";
  return document;
}
