import type { BlockDocument, RichTextDocument } from "@/lib/communication-templates/block-document";
import type { TemplateVariable } from "@/lib/communication-templates/variables";
import { emptyDocument, paragraphDoc } from "@/components/communications/templates/builder/block-model";
import type { TemplateEditorKind, TemplatePurposeKind, TemplateVersionView } from "@/components/communications/templates/builder/types";

// The builder's editable state and the request body the WP-3B content schema accepts. Pure (no React),
// so the template list can reuse it for "Duplicate" and tests can check it directly.

export type BuilderDraft = {
  name: string;
  locale: string;
  subject: string;
  purpose: TemplatePurposeKind;
  editorType: Exclude<TemplateEditorKind, "plain">;
  design: BlockDocument | null;
  richText: RichTextDocument | null;
  htmlBody: string;
  textBody: string;
  variables: TemplateVariable[];
  description: string;
};

/**
 * The starting HTML for a new Custom HTML template. UI audit TB-01: it uses no variable of its own (a
 * `{{first_name}}` here was undeclared, so the builder showed an error before the author typed anything).
 * The two compliance placeholders stay: marketing email must contain them, and they need no declaring.
 */
export const DEFAULT_CUSTOM_HTML = "<p>Hello,</p>\n<p>Write your message here.</p>\n<p><a href=\"{{system.unsubscribe_url}}\">Unsubscribe</a></p>\n<p>{{system.postal_address}}</p>";
export const DEFAULT_CUSTOM_TEXT = "Hello,\n\nWrite your message here.\n\nUnsubscribe: {{system.unsubscribe_url}}\n{{system.postal_address}}";

export function draftFromVersion(version: TemplateVersionView | null, editorType: Exclude<TemplateEditorKind, "plain"> = "blocks"): BuilderDraft {
  const kind = (version?.editorType && version.editorType !== "plain" ? version.editorType : editorType) as BuilderDraft["editorType"];
  const purpose = (version?.purpose ?? "MARKETING") as TemplatePurposeKind;
  return {
    name: version?.name ?? "",
    locale: version?.locale ?? "en",
    subject: version?.subject ?? "",
    purpose,
    editorType: kind,
    design: kind === "blocks" ? ((version?.designJson as BlockDocument | null) ?? emptyDocument(purpose)) : null,
    richText: kind === "rich_text" ? ((version?.designJson as RichTextDocument | null) ?? { schemaVersion: 1, type: "rich_text", doc: paragraphDoc("Write your message here.") }) : null,
    htmlBody: kind === "custom_html" ? (version?.htmlBody ?? DEFAULT_CUSTOM_HTML) : "",
    textBody: kind === "custom_html" ? (version ? version.textBody ?? "" : DEFAULT_CUSTOM_TEXT) : "",
    variables: version?.variables ?? [],
    description: version?.description ?? "",
  };
}

/** The body the WP-3B content schema accepts (strict): only the fields for this editor type. */
export function contentPayload(draft: BuilderDraft) {
  const base = {
    editorType: draft.editorType,
    purpose: draft.purpose,
    subject: draft.subject,
    variables: draft.variables,
    description: draft.description.trim() ? draft.description.trim() : null,
  };
  if (draft.editorType === "blocks") return { ...base, designJson: draft.design };
  if (draft.editorType === "rich_text") return { ...base, designJson: draft.richText };
  return { ...base, htmlBody: draft.htmlBody, textBody: draft.textBody };
}
