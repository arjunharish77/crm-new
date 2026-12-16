import { richTextDocSchema, type RichTextDoc } from "@/lib/communication-templates/block-document";
import { docVariableKeys, isComposerDocEmpty } from "@/lib/communication-templates/composer-doc";
import { MAX_SUBJECT_LENGTH } from "@/lib/communication-templates/content";
import { htmlToText } from "@/lib/communication-html/html-text";
import { buildPreviewDocument } from "@/lib/communication-html/preview";
import { renderCustomHtmlDocument, renderRichTextFragment } from "@/lib/communication-html/render";
import { sanitizeEmailHtml } from "@/lib/communication-html/sanitizer";

// Record email composer (piece 2, 2026-12-16). SERVER ONLY (the sanitizer needs Node).
//
// The composer never sends HTML. It sends the rich-text editor's structured document (the WP-3B
// RichTextDoc the template builder already uses: paragraphs, headings, lists, bold / italic /
// underline / strike, links, hard breaks). Here, on the server:
//   1. the document is validated again (richTextDocSchema: allowed nodes and marks, link schemes);
//   2. its HTML is built from escaped text by the template renderer (renderRichTextFragment);
//   3. that HTML goes through the shared sanitizer, sanitizeEmailHtml (the one allowlist every piece
//      of HTML in the system passes);
//   4. the plain-text alternative is derived from the SANITIZED HTML (htmlToText).
// The send intent sanitizes the fragment once more when it builds the message document (custom-HTML
// path, comm-send-intent.ts), so no unsanitized HTML can reach a snapshot whoever the caller is.
//
// Composer content holds no placeholders: a {{...}} left in the subject or body (after snippet
// expansion) is refused, so a raw token is never sent and a link to a compliance placeholder can't be
// smuggled into a one-to-one message.

export type ComposedEmail = {
  subject: string;
  /** Sanitized HTML fragment (no document shell). */
  html: string;
  /** Plain-text alternative, derived from `html`. */
  text: string;
};

export class ComposerContentError extends Error {
  constructor(readonly code: "SUBJECT_REQUIRED" | "SUBJECT_INVALID" | "BODY_REQUIRED" | "BODY_INVALID" | "PLACEHOLDER_NOT_ALLOWED") {
    super(code);
    this.name = "ComposerContentError";
  }
}

// eslint-disable-next-line no-control-regex
const SUBJECT_CONTROL = /[\u0000-\u001f\u007f\u2028\u2029]/;
const PLACEHOLDER = /\{\{|\}\}/;

/** A subject line: trimmed, one line, at most 300 characters, no placeholders. */
export function cleanComposerSubject(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) throw new ComposerContentError("SUBJECT_REQUIRED");
  const subject = raw.trim();
  if (subject.length > MAX_SUBJECT_LENGTH || SUBJECT_CONTROL.test(subject)) throw new ComposerContentError("SUBJECT_INVALID");
  if (PLACEHOLDER.test(subject)) throw new ComposerContentError("PLACEHOLDER_NOT_ALLOWED");
  return subject;
}

/** The editor document, validated (never trusted from the browser). */
export function parseComposerDoc(raw: unknown): RichTextDoc {
  const parsed = richTextDocSchema.safeParse(raw);
  if (!parsed.success) throw new ComposerContentError("BODY_INVALID");
  if (isComposerDocEmpty(parsed.data)) throw new ComposerContentError("BODY_REQUIRED");
  if (docVariableKeys(parsed.data).length) throw new ComposerContentError("PLACEHOLDER_NOT_ALLOWED");
  return parsed.data;
}

/** Steps 2-4: escaped HTML from the document -> the shared sanitizer -> text from the sanitized HTML. */
export function renderComposerBody(doc: RichTextDoc): { html: string; text: string } {
  const html = sanitizeEmailHtml(renderRichTextFragment(doc)).html;
  const text = htmlToText(html);
  if (!html || !text.trim()) throw new ComposerContentError("BODY_REQUIRED");
  if (PLACEHOLDER.test(html) || PLACEHOLDER.test(text)) throw new ComposerContentError("PLACEHOLDER_NOT_ALLOWED");
  return { html, text };
}

export function composeEmail(input: { subject: unknown; doc: RichTextDoc }): ComposedEmail {
  const subject = cleanComposerSubject(input.subject);
  return { subject, ...renderComposerBody(input.doc) };
}

/**
 * The document the recipient's mail client shows, as the send intent builds it (sanitized again, in
 * the custom-HTML shell), made inert for the composer's sandboxed preview frame.
 */
export function composerPreviewDocument(html: string, text: string): string {
  return buildPreviewDocument(renderCustomHtmlDocument(html, { text }).html, { loadImages: false });
}
