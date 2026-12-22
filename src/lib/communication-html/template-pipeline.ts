import { parseBlockDocument, parseRichTextDocument, type BlockDocument, type RichTextDocument, type Block } from "@/lib/communication-templates/block-document";
import type { ContentIssue, NormalizedTemplateContent } from "@/lib/communication-templates/content";
import { MAX_HTML_BODY_BYTES } from "@/lib/communication-templates/content";
import { renderTemplateVariables, type RenderMode, type SystemPlaceholder, type TemplateVariable, type VariableValue } from "@/lib/communication-templates/variables";
import { checkEmail, type EmailChecks } from "@/lib/communication-html/checks";
import { applyTemplateVariablesToHtml, findHtmlTokenProblems } from "@/lib/communication-html/html-variables";
import { applyLinkPolicy, type LinkPlan, type TrackingSetting } from "@/lib/communication-html/link-policy";
import { applyClickTracking, type ClickTrackingHook } from "@/lib/communication-html/click-tracking";
import { buildPreviewDocument } from "@/lib/communication-html/preview";
import { renderBlockDocument, renderCustomHtmlDocument, renderRichTextDocument, sha256Hex, type RenderedEmail } from "@/lib/communication-html/render";
import { SANITIZER_VERSION, sanitizeEmailHtml } from "@/lib/communication-html/sanitizer";

// Communications P3 WP-3C: the three moments HTML is handled, in one place. SERVER ONLY.
//
// 1. SAVE (prepareTemplateContentForStorage): after WP-3B validation, custom HTML is sanitized
//    (custom-HTML templates and custom-HTML blocks), block and rich-text designs are rendered, and
//    the result is stored: htmlBody (the rendered document, tokens in place; for custom_html the
//    sanitized fragment the author edits), textBody (the plain-text part) and sanitizerVersion.
//    Accessibility errors (an image without alt) and token misplacement refuse the save.
// 2. PREVIEW (buildTemplatePreview): stored or freshly rendered HTML -> link policy -> variables
//    in preview mode (masked values) -> sandboxed preview document.
// 3. SEND (prepareEmailForDelivery, for P2 WP-J / P3 WP-3F to call): the stored, approved HTML
//    (custom HTML sanitized again here) -> link policy for the message purpose and campaign
//    (tracking, UTM) -> variables in send mode, with the compliance links from WP-H's
//    buildPreferenceLinks as `system` values -> (P3 WP-3L) when the caller passes `clickTracking`, the
//    tracked links of a MARKETING message are rewritten to the CRM's click redirect and the open pixel
//    is added (click-tracking.ts). Nothing here sends.

export type StoredTemplateContent = NormalizedTemplateContent & {
  sanitizerVersion: string | null;
  checks: EmailChecks | null;
  htmlHash: string | null;
};

export type StorageResult = { ok: true; content: StoredTemplateContent } | { ok: false; issues: ContentIssue[] };

const byteLength = (value: string) => new TextEncoder().encode(value).length;

function sanitizeDesignCustomHtml(doc: BlockDocument, issues: ContentIssue[], warnings: ContentIssue[]): BlockDocument {
  const clean = (block: Block, location: string): Block => {
    if (block.type === "custom_html") {
      const result = sanitizeEmailHtml(block.html);
      if (!result.html) issues.push({ code: "CUSTOM_HTML_EMPTY_AFTER_SANITIZE", location: `${location}.html`, message: "Nothing in this HTML is allowed in an email." });
      else if (result.changed) warnings.push({ code: "CUSTOM_HTML_SANITIZED", location: `${location}.html`, message: result.removedTags.length ? `Removed: ${result.removedTags.join(", ")}` : "Some HTML was removed or rewritten." });
      for (const problem of findHtmlTokenProblems(result.html)) issues.push({ code: problem.code, location: `${location}.html` });
      return { ...block, html: result.html || block.html };
    }
    if (block.type === "columns") {
      return { ...block, columns: block.columns.map((col, c) => ({ ...col, blocks: col.blocks.map((leaf, l) => clean(leaf as Block, `${location}.columns.${c}.blocks.${l}`) as typeof leaf) })) };
    }
    return block;
  };
  return { ...doc, blocks: doc.blocks.map((block, index) => clean(block, `designJson.blocks.${index}`)) };
}

function checkIssues(checks: EmailChecks, issues: ContentIssue[], warnings: ContentIssue[], location: string) {
  for (const issue of checks.issues) {
    const entry = { code: issue.code, location: `${location}:${issue.location}`, message: issue.message };
    if (issue.severity === "error") issues.push(entry);
    else warnings.push(entry);
  }
}

/** Step 1 (save). `content` is WP-3B's validated, normalized content. Pure; never throws for bad input. */
export function prepareTemplateContentForStorage(content: NormalizedTemplateContent, options: { locale?: string } = {}): StorageResult {
  const issues: ContentIssue[] = [];
  const warnings: ContentIssue[] = [...content.warnings];
  if (content.editorType === "plain") return { ok: true, content: { ...content, sanitizerVersion: null, checks: null, htmlHash: null } };

  let rendered: RenderedEmail;
  let designJson = content.designJson;
  let htmlBody: string;
  let textBody = content.textBody;
  if (content.editorType === "custom_html") {
    const sanitized = sanitizeEmailHtml(content.htmlBody ?? "");
    if (!sanitized.html) issues.push({ code: "HTML_EMPTY_AFTER_SANITIZE", location: "htmlBody", message: "Nothing in this HTML is allowed in an email." });
    else if (sanitized.changed) warnings.push({ code: "HTML_SANITIZED", location: "htmlBody", message: sanitized.removedTags.length ? `Removed: ${sanitized.removedTags.join(", ")}` : "Some HTML was removed or rewritten." });
    if (content.purpose === "MARKETING") {
      // The compliance placeholders must survive sanitizing (WP-3B checked the input).
      if (!/href="\{\{\s*system\.unsubscribe_url\s*\}\}"/.test(sanitized.html)) issues.push({ code: "COMPLIANCE_PLACEHOLDER_REQUIRED", location: "htmlBody", key: "system.unsubscribe_url", message: "Add a link whose address is {{system.unsubscribe_url}}." });
      if (!/\{\{\s*system\.postal_address\s*\}\}/.test(sanitized.html)) issues.push({ code: "COMPLIANCE_PLACEHOLDER_REQUIRED", location: "htmlBody", key: "system.postal_address" });
    }
    for (const problem of findHtmlTokenProblems(sanitized.html)) issues.push({ code: problem.code, location: `htmlBody:${problem.location}` });
    rendered = renderCustomHtmlDocument(sanitized.html, { text: content.textBody, lang: options.locale });
    htmlBody = sanitized.html;
  } else if (content.editorType === "blocks") {
    const parsed = parseBlockDocument(content.designJson);
    if (!parsed.ok) return { ok: false, issues: parsed.issues.map((issue) => ({ code: "DESIGN_INVALID", location: `designJson.${issue.path}`, message: issue.message })) };
    const clean = sanitizeDesignCustomHtml(parsed.value, issues, warnings);
    designJson = clean;
    rendered = renderBlockDocument(clean);
    htmlBody = rendered.html;
    textBody = rendered.text;
  } else {
    const parsed = parseRichTextDocument(content.designJson);
    if (!parsed.ok) return { ok: false, issues: parsed.issues.map((issue) => ({ code: "DESIGN_INVALID", location: `designJson.${issue.path}`, message: issue.message })) };
    rendered = renderRichTextDocument(parsed.value, { purpose: content.purpose, lang: options.locale });
    htmlBody = rendered.html;
    textBody = rendered.text;
  }
  for (const problem of findHtmlTokenProblems(rendered.html)) issues.push({ code: problem.code, location: `html:${problem.location}` });
  checkIssues(rendered.checks, issues, warnings, "html");
  if (byteLength(htmlBody) > MAX_HTML_BODY_BYTES) issues.push({ code: "HTML_TOO_LARGE", location: "htmlBody", message: "The rendered email is larger than 512 KB." });
  if (issues.length) return { ok: false, issues: dedupe(issues) };
  return {
    ok: true,
    content: { ...content, designJson, htmlBody, textBody, warnings: dedupe(warnings), sanitizerVersion: SANITIZER_VERSION, checks: rendered.checks, htmlHash: rendered.htmlHash },
  };
}

function dedupe(list: ContentIssue[]) {
  const seen = new Set<string>();
  return list.filter((issue) => {
    const id = `${issue.code}|${issue.location}|${issue.key ?? ""}`;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

export type DeliverableRow = { editorType: string | null; htmlBody: string | null; textBody?: string | null; locale?: string | null };

/**
 * The template-mode HTML document for a stored version, or null when it has none (plain text, or a
 * block/rich-text version saved before WP-3C: TEMPLATE_HTML_NOT_RENDERED). Custom HTML is
 * sanitized again here (at render), as at save.
 */
export function templateHtmlForDelivery(row: DeliverableRow): string | null {
  const editorType = row.editorType ?? "plain";
  if (!row.htmlBody) return null;
  if (editorType === "blocks" || editorType === "rich_text") return row.htmlBody;
  if (editorType === "custom_html") return renderCustomHtmlDocument(row.htmlBody, { text: row.textBody ?? null, lang: row.locale ?? undefined }).html;
  return null;
}

export type DeliveryOptions = {
  templateHtml: string;
  textBody: string;
  subject: string | null;
  purpose: string | null;
  tracking?: TrackingSetting;
  utm?: Record<string, unknown> | null;
  variables: readonly TemplateVariable[];
  values: Readonly<Record<string, VariableValue | undefined>>;
  mode: RenderMode;
  /** The compliance links and address (WP-H buildPreferenceLinks; the tenant's postal address). */
  system?: Partial<Record<SystemPlaceholder, string>>;
  /**
   * P3 WP-3L: tokens bound to this tenant and message (comm-tracking-token.ts buildClickTrackingHook).
   * Absent (or null): links stay as the plan marked them (clickRewrite PLAN_ONLY). Only MARKETING links
   * the plan marked TRACKED are ever rewritten; the pixel only when the plan tracks opens.
   */
  clickTracking?: ClickTrackingHook | null;
  /** Leave every web link trackable whatever the purpose (link-policy trackAllPurposes, 22 Dec 2026). */
  trackAllPurposes?: boolean;
};

export type PreparedEmail = {
  subject: string | null;
  html: string;
  text: string;
  /** SHA-256 of the personalised HTML (what a snapshot stores, before SES adds anything). */
  htmlHash: string;
  linkPlan: LinkPlan;
  masked: string[];
  defaulted: string[];
  missing: string[];
};

/** Steps 2 and 3: link policy, then variables (each value escaped for where it lands). Throws TemplateVariableError. */
export function prepareEmailForDelivery(options: DeliveryOptions): PreparedEmail {
  const { html: linked, plan } = applyLinkPolicy(options.templateHtml, { purpose: options.purpose, tracking: options.tracking, utm: options.utm, trackAllPurposes: options.trackAllPurposes });
  const base = { variables: options.variables, values: options.values, mode: options.mode, system: options.system };
  const html = applyTemplateVariablesToHtml(linked, base);
  const text = renderTemplateVariables(options.textBody, { ...base, context: "text", allowSystem: true });
  const subject = options.subject === null ? null : renderTemplateVariables(options.subject, { ...base, context: "header" });
  const merge = (key: "masked" | "defaulted" | "missing") => [...new Set([...(subject?.[key] ?? []), ...html[key], ...text[key]])].sort();
  const tracked = options.mode === "send" ? applyClickTracking(html.output, plan, options.clickTracking) : { html: html.output, rewritten: 0, pixel: false };
  const linkPlan: LinkPlan = tracked.rewritten > 0 || tracked.pixel ? { ...plan, clickRewrite: "REDIRECT", rewrittenLinkCount: tracked.rewritten, openPixel: tracked.pixel } : plan;
  return {
    subject: subject?.output ?? null,
    html: tracked.html,
    text: text.output,
    htmlHash: sha256Hex(tracked.html),
    linkPlan,
    masked: merge("masked"),
    defaulted: merge("defaulted"),
    missing: merge("missing"),
  };
}

export type TemplatePreview = {
  /** The sandboxed preview document (srcdoc). */
  html: string;
  linkPlan: LinkPlan;
  checks: EmailChecks;
  masked: string[];
  defaulted: string[];
  missing: string[];
};

/** Step 2 for the builder: the template's HTML filled with preview values, made inert. */
export function buildTemplatePreview(options: Omit<DeliveryOptions, "mode" | "system" | "subject" | "textBody"> & { loadImages?: boolean; doc?: BlockDocument | RichTextDocument | null }): TemplatePreview {
  const prepared = prepareEmailForDelivery({ ...options, subject: null, textBody: "", mode: "preview" });
  const doc = options.doc && (options.doc as BlockDocument).type === "email" ? (options.doc as BlockDocument) : null;
  return {
    html: buildPreviewDocument(prepared.html, { loadImages: options.loadImages }),
    linkPlan: prepared.linkPlan,
    checks: checkEmail(options.templateHtml, { doc }),
    masked: prepared.masked,
    defaulted: prepared.defaulted,
    missing: prepared.missing,
  };
}
