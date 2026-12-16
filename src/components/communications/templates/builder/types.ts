import type { EmailChecks } from "@/lib/communication-html/checks";
import type { LinkPlan } from "@/lib/communication-html/link-policy";
import type { TemplateVariable } from "@/lib/communication-templates/variables";
import { issueSentence } from "@/components/communications/templates/builder/issue-copy";

// Shapes returned by /api/communications/templates/** (src/lib/server/communication-template-catalogue.ts).

/** Communications › Templates (moved from Settings › Messaging & AI › Email templates by WP-3O, Q17). */
export const TEMPLATES_PATH = "/dashboard/communications/templates";

export type TemplateEditorKind = "blocks" | "rich_text" | "custom_html" | "plain";
export type TemplatePurposeKind = "TRANSACTIONAL" | "BUSINESS_COMMUNICATION" | "MARKETING";

export type TemplateVersionView = {
  id: string;
  channel: string;
  name: string;
  locale: string;
  version: number;
  approvalStatus: string;
  isActive: boolean;
  editorType: TemplateEditorKind;
  purpose: TemplatePurposeKind | null;
  subject: string | null;
  designJson: unknown;
  textBody: string;
  htmlBody: string | null;
  variables: TemplateVariable[];
  folderId: string | null;
  description: string | null;
  contentHash: string | null;
  sanitizerVersion: string | null;
  editable: boolean;
  sendBlockers: string[];
  updatedAt: string | null;
  /** Returned by the catalogue API (toVersion); optional here so older fixtures still type-check. */
  approvedAt?: string | null;
  createdBy?: string | null;
  createdAt?: string | null;
  usedAt?: string | null;
};

/**
 * WP-3O follow-up: GET /api/communications/templates/approved(/:id). An APPROVED version of an active
 * email template, read-only (no draft, design JSON, stored HTML or edit token). `masked` marks a
 * variable whose field this viewer can't read.
 */
export type ApprovedTemplateVersionView = {
  id: string;
  channel: string;
  name: string;
  locale: string;
  version: number;
  approvalStatus: "APPROVED";
  approvedAt: string | null;
  editorType: TemplateEditorKind;
  purpose: TemplatePurposeKind | null;
  subject: string | null;
  description: string | null;
  variables: Array<TemplateVariable & { masked: boolean }>;
  contentHash: string | null;
  sendBlockers: string[];
};
export type ApprovedTemplateReadResponse = { template: ApprovedTemplateVersionView; preview: PreviewResponse };

export type FieldOption = { source: TemplateVariable["source"]; fieldId: string; label: string; type: string; custom: boolean };

export type ContentIssue = { code: string; location: string; key?: string; message?: string };

export type SaveResponse = { template: TemplateVersionView; warnings: ContentIssue[] };

export type PreviewResponse = {
  subject: string | null;
  text: string;
  html: string | null;
  htmlAvailable: boolean;
  links: LinkPlan | null;
  checks: EmailChecks | null;
  masked: string[];
  defaulted: string[];
  missing: string[];
  note: string | null;
  warnings?: ContentIssue[];
  htmlHash?: string | null;
};

export const PURPOSE_LABELS: Record<TemplatePurposeKind, string> = {
  MARKETING: "Marketing",
  BUSINESS_COMMUNICATION: "Business communication",
  TRANSACTIONAL: "Transactional",
};

export const EDITOR_LABELS: Record<TemplateEditorKind, string> = {
  blocks: "Drag-and-drop",
  rich_text: "Rich text",
  custom_html: "Custom HTML",
  plain: "Plain text",
};

/**
 * A readable line for one validation issue. UI audit TB-03: plain words, no codes or data paths. The
 * builder uses describeIssue (issue-copy.ts) with the document, which also names the block.
 */
export function issueText(issue: ContentIssue): string {
  return issueSentence(issue);
}
