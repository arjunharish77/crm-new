import type { BlockDocument } from "@/lib/communication-templates/block-document";
import type { TemplateVariable } from "@/lib/communication-templates/variables";
import { blockTypeLabel } from "@/components/communications/templates/builder/block-model";
import type { ContentIssue, FieldOption } from "@/components/communications/templates/builder/types";
import { variableLabel } from "@/components/communications/templates/builder/variable-insert";

// UI audit TB-03, TB-04, TB-06, TB-21: the template builder's messages in plain words. The server sends
// stable codes and data locations ("TEMPLATE_VARIABLE_UNKNOWN" at "designJson.blocks.3.content.0");
// this turns them into a sentence and a place the author recognises ("Block 4 (Text)"), and finds the
// block to select. Self-contained: a shared code-to-words helper (src/lib/communication-copy) didn't
// exist when this was written; move these maps there if one is added.

export type IssueContext = {
  doc?: BlockDocument | null;
  variables?: readonly TemplateVariable[];
  fields?: readonly FieldOption[];
};

export type DescribedIssue = {
  /** The whole line shown to the author: "Where: what to do". */
  text: string;
  /** Just the sentence. */
  sentence: string;
  /** The place, in words ("Subject", "Block 4 (Text)"), or null when it is the whole template. */
  where: string | null;
  /** The top-level block to select, when the problem is inside one. */
  blockId: string | null;
  /** The form area the problem belongs to, for focusing. */
  area: "name" | "subject" | "variables" | "html" | "text" | "message" | "blocks" | null;
};

const ALT_TEXT = "Describe the image (alt text), or mark it as decorative.";

/** Design schema messages (zod refinements in block-document.ts). */
const DESIGN_MESSAGES: Record<string, string> = {
  IMAGE_ALT_REQUIRED: ALT_TEXT,
  IMAGE_URL_HTTPS_ONLY: "Images must use an https address.",
  SOCIAL_URL_HTTPS_ONLY: "Social links must use an https address, without variables.",
  FOOTER_MUST_BE_LAST: "The footer must be the last block.",
  FOOTER_AT_MOST_ONCE: "The email can have only one footer.",
  BLOCK_ID_DUPLICATE: "Two blocks got the same id. Delete the copy and duplicate the block again.",
  COLUMN_WIDTHS_MUST_TOTAL_100: "The column widths must add up to 100%.",
  CUSTOM_HTML_TOO_LARGE: "This HTML block is too large. Shorten it.",
  DESIGN_TOO_LARGE: "The email is too large. Remove some blocks or shorten the text.",
};

function systemName(key: string | undefined) {
  if (key === "system.unsubscribe_url") return "the unsubscribe link";
  if (key === "system.preference_url") return "the email preferences link";
  if (key === "system.postal_address") return "your postal address";
  return null;
}

function token(key: string | undefined) {
  return key ? `{{${key}}}` : "A variable";
}

function looksLikeSentence(message: string | undefined): message is string {
  if (!message) return false;
  if (/^[A-Z0-9_:]+$/.test(message)) return false; // a code
  if (/\b(designJson|blocks\.\d|variables\.\d)\b/.test(message)) return false; // a data path
  if (/^(Invalid|Too (small|big)|Expected|Required$)/.test(message)) return false; // zod's developer wording
  return /\s/.test(message);
}

function humanise(code: string) {
  const words = code.toLowerCase().replace(/_/g, " ").trim();
  return words ? `${words.charAt(0).toUpperCase()}${words.slice(1)}.` : "Something needs fixing.";
}

/** Fallback for a design field that failed the schema, by the last part of its path. */
function designFieldSentence(location: string): string {
  if (/\.alt$/.test(location)) return ALT_TEXT;
  if (/\.src$/.test(location)) return "Add the image's https address.";
  if (/\.href$/.test(location) || /\.links\.\d+(\.url)?$/.test(location)) return "Add a full link address, starting with https://.";
  if (/\.label$/.test(location)) return "The button needs text.";
  if (/\.(unsubscribeLabel|preferencesLabel)$/.test(location)) return "The footer's link text can't be empty.";
  if (/\.html$/.test(location)) return "Add some HTML to this block, or delete it.";
  if (/\.(color|backgroundColor|textColor|linkColor|contentBackgroundColor)$/.test(location)) return "Use a colour like #1a2b3c.";
  if (/settings\.lang$/.test(location)) return "Choose the email's language.";
  if (/\.content(\.|$)/.test(location) || /\.text$/.test(location)) return "Add some text, or delete this block.";
  return "Something in this block isn't filled in correctly. Check its settings.";
}

/** The sentence for one issue, without the place. */
export function issueSentence(issue: ContentIssue, context: IssueContext = {}): string {
  const label = issue.key && !issue.key.startsWith("system.") && !issue.key.startsWith("snippet:") ? variableLabel(issue.key, context.variables ?? [], context.fields ?? []) : null;
  const named = issue.key ? `${token(issue.key)}${label && label !== issue.key ? ` (${label})` : ""}` : "A variable";
  switch (issue.code) {
    case "NAME_REQUIRED":
      return "Give the template a name.";
    case "SUBJECT_REQUIRED":
      return "Add a subject.";
    case "SUBJECT_SINGLE_LINE":
      return "The subject must be on one line.";
    case "TEMPLATE_VARIABLE_UNKNOWN":
      return `${token(issue.key)} isn't set up in this template. Use "Insert field" to add a field, or add it under Variables.`;
    case "TEMPLATE_VARIABLE_SYNTAX":
      return "A variable is typed incorrectly. Variables look like {{name}}, with two braces on each side.";
    case "TEMPLATE_VARIABLE_NOT_ALLOWED":
      if (issue.key?.startsWith("snippet:")) return "Snippets can't be used in this kind of template.";
      if (systemName(issue.key)) return `${systemName(issue.key)!.replace(/^./, (c) => c.toUpperCase())} can only go in the footer or in custom HTML.`;
      return "A variable can't be used in this spot.";
    case "TEMPLATE_VARIABLE_URL_POSITION":
      return "In a link, a variable can only go after the \"?\" (for example https://example.com/?ref={{lead_name}}).";
    case "TEMPLATE_URL_INVALID":
      return "This link isn't a valid address.";
    case "TEMPLATE_URL_SCHEME":
      return "Links must start with https://, http://, mailto: or tel:.";
    case "TEMPLATE_VARIABLE_FIELD_UNKNOWN":
      return `The field behind ${named} no longer exists. Pick another field for it under Variables.`;
    case "TEMPLATE_VARIABLE_FIELD_FORBIDDEN":
      return `You can't see the field behind ${named}, so you can't use it. Remove it under Variables.`;
    case "TEMPLATE_VARIABLE_UNUSED":
      return `${named} is set up but not used. Remove it under Variables if you don't need it.`;
    case "TEMPLATE_VARIABLE_MISSING":
      return `${named} is required but has no value or default.`;
    case "TEMPLATE_VARIABLE_UNAVAILABLE":
      return `${named} can't be filled in for this person.`;
    case "TEXT_REQUIRED":
      return issue.location === "textBody" ? "Add a plain-text version of the email." : "Add some text.";
    case "HTML_REQUIRED":
      return "Add the email's HTML.";
    case "HTML_TOO_LARGE":
      return "The email is larger than 512 KB. Remove some content.";
    case "HTML_EMPTY_AFTER_SANITIZE":
    case "CUSTOM_HTML_EMPTY_AFTER_SANITIZE":
      return "Nothing in this HTML is allowed in an email (scripts, forms and frames are removed).";
    case "HTML_SANITIZED":
    case "CUSTOM_HTML_SANITIZED":
      return `Some unsafe HTML was removed${issue.message?.startsWith("Removed:") ? ` (${issue.message.slice(8).trim()})` : ""}. Check the preview.`;
    case "CUSTOM_HTML_NEEDS_SANITIZER":
      return "This email has a custom HTML block. Check the preview after saving.";
    case "HTML_UNTERMINATED_TAG":
    case "HTML_UNTERMINATED_COMMENT":
    case "HTML_UNTERMINATED_RAW_TEXT":
    case "HTML_MALFORMED_ATTRIBUTE":
      return "The HTML has a broken tag. Check that every tag, quote and comment is closed.";
    case "COMPLIANCE_PLACEHOLDER_REQUIRED":
      if (issue.key === "system.unsubscribe_url") return "Marketing email must have an unsubscribe link: add a link whose address is {{system.unsubscribe_url}}.";
      if (issue.key === "system.postal_address") return "Marketing email must show your postal address: add {{system.postal_address}}.";
      return "Marketing email must have an unsubscribe link and your postal address.";
    case "FOOTER_REQUIRED":
      return "Marketing email needs the compliance footer. Add it below the blocks.";
    case "HTTP_LINK":
      return "This link uses http. Prefer https, which is encrypted.";
    case "DESIGN_INVALID":
      if (issue.message && DESIGN_MESSAGES[issue.message]) return DESIGN_MESSAGES[issue.message];
      return designFieldSentence(issue.location ?? "");
    case "TEXT_DERIVED":
    case "HTML_NOT_ACCEPTED":
    case "DESIGN_NOT_ACCEPTED":
    case "EDITOR_TYPE_EMAIL_ONLY":
      return "The builder sent something the server didn't expect. Reload the page and try again.";
    case "SNIPPET_UNKNOWN":
      return `The snippet ${token(issue.key)} doesn't exist.`;
    default:
      if (issue.code.startsWith("INVALID_") || issue.code === "INVALID_JSON") {
        if (/^variables\.\d+\.key$/.test(issue.location ?? "")) return "A variable key isn't valid. Use lower-case letters, digits and _, starting with a letter.";
        if (/^variables\.\d+\.default$/.test(issue.location ?? "")) return "A variable's default can't contain {{, }} or line breaks.";
        return "Some details aren't valid. Check the highlighted settings.";
      }
      if (DESIGN_MESSAGES[issue.code]) return DESIGN_MESSAGES[issue.code];
      if (looksLikeSentence(issue.message)) return issue.message;
      return humanise(issue.code);
  }
}

type Where = { where: string | null; blockId: string | null; area: DescribedIssue["area"] };

/** The place an issue points at, in words, and the block to select. */
export function issueWhere(location: string | undefined, context: IssueContext = {}): Where {
  const at = String(location ?? "");
  if (!at) return { where: null, blockId: null, area: null };
  if (at === "name") return { where: "Name", blockId: null, area: "name" };
  if (at === "subject") return { where: "Subject", blockId: null, area: "subject" };
  if (at === "htmlBody") return { where: "HTML", blockId: null, area: "html" };
  if (at === "textBody") return { where: "Plain-text version", blockId: null, area: "text" };
  if (at === "variables" || at.startsWith("variables.")) return { where: "Variables", blockId: null, area: "variables" };
  if (at.startsWith("designJson.doc") || at === "doc" || at.startsWith("doc.")) return { where: "Message", blockId: null, area: "message" };
  if (at.startsWith("designJson.settings")) return { where: "Email settings", blockId: null, area: "blocks" };
  const block = /^(?:designJson\.)?blocks\.(\d+)(?:\.columns\.(\d+)(?:\.(?:blocks\.)?(\d+))?)?/.exec(at);
  if (block) {
    const index = Number(block[1]);
    const target = context.doc?.blocks[index];
    if (!target) return { where: `Block ${index + 1}`, blockId: null, area: "blocks" };
    if (target.type === "footer") return { where: "Footer", blockId: target.id, area: "blocks" };
    let where = `Block ${index + 1} (${blockTypeLabel(target.type)})`;
    if (target.type === "columns" && block[2] !== undefined) {
      const column = Number(block[2]);
      const leaf = block[3] !== undefined ? target.columns[column]?.blocks[Number(block[3])] : undefined;
      where += `, column ${column + 1}${leaf ? `, ${blockTypeLabel(leaf.type).toLowerCase()}` : ""}`;
    }
    return { where, blockId: target.id, area: "blocks" };
  }
  if (at === "designJson.blocks" || at === "designJson" || at === "blocks") return { where: "Blocks", blockId: null, area: "blocks" };
  return { where: null, blockId: null, area: null };
}

export function describeIssue(issue: ContentIssue, context: IssueContext = {}): DescribedIssue {
  const sentence = issueSentence(issue, context);
  const { where, blockId, area } = issueWhere(issue.location, context);
  return { sentence, where, blockId, area, text: where ? `${where}: ${sentence}` : sentence };
}

/** Top-level block ids that have at least one issue (for the red marker on the canvas). */
export function blockIdsWithIssues(issues: readonly ContentIssue[], doc: BlockDocument | null | undefined): Set<string> {
  const ids = new Set<string>();
  for (const issue of issues) {
    const { blockId } = issueWhere(issue.location, { doc });
    if (blockId) ids.add(blockId);
  }
  return ids;
}

// ---------------------------------------------------------------------------------------------
// Approval status and send blockers (TB-04)
// ---------------------------------------------------------------------------------------------
export type ApprovalTone = "neutral" | "warning" | "success" | "danger";
/** Same labels and tones as the Settings approval card (template-approval-card.tsx), kept here so the builder doesn't import Settings. */
export const APPROVAL_STATUS: Record<string, { label: string; tone: ApprovalTone }> = {
  DRAFT: { label: "Draft", tone: "neutral" },
  PENDING_APPROVAL: { label: "Waiting for approval", tone: "warning" },
  APPROVED: { label: "Approved", tone: "success" },
  REJECTED: { label: "Rejected", tone: "danger" },
};

export function approvalStatusOf(status: string | null | undefined) {
  return APPROVAL_STATUS[String(status ?? "DRAFT")] ?? { label: humanise(String(status)).replace(/\.$/, ""), tone: "neutral" as const };
}

const BLOCKER_TEXT: Record<string, string> = {
  TEMPLATE_ARCHIVED: "Archived",
  TEMPLATE_PURPOSE_REQUIRED: "Choose a purpose",
  TEMPLATE_NOT_APPROVED: "Waiting for approval",
  TEMPLATE_REJECTED: "Rejected",
  TEMPLATE_HTML_NOT_RENDERED: "Save once to build the email",
  TEMPLATE_HTML_NOT_SANITIZED: "Save once to check the HTML",
};

export function blockerText(code: string): string {
  return BLOCKER_TEXT[code] ?? humanise(code).replace(/\.$/, "");
}

/** Blockers in words, without repeating what the approval badge already says. */
export function blockerSummary(codes: readonly string[], status?: string | null): string {
  const shown = codes.filter((code) => !(code === "TEMPLATE_NOT_APPROVED" && status === "PENDING_APPROVAL") && !(code === "TEMPLATE_REJECTED" && status === "REJECTED"));
  return [...new Set(shown.map(blockerText))].join(" · ");
}

// ---------------------------------------------------------------------------------------------
// Link tracking decisions in the preview (TB-06)
// ---------------------------------------------------------------------------------------------
const LINK_DECISION_TEXT: Record<string, string> = {
  TRACKED: "tracked",
  NOT_MARKETING: "not tracked: only marketing email is tracked",
  SYSTEM_LINK: "never tracked: unsubscribe and preference links",
  NON_WEB_SCHEME: "not tracked: email and phone links",
  AUTHOR_NO_TRACK: "not tracked: you turned tracking off for this link",
  TRACKING_OFF: "not tracked: click tracking is off",
};

export function linkDecisionText(decision: string, tracked: boolean): string {
  return LINK_DECISION_TEXT[decision] ?? (tracked ? "tracked" : "not tracked");
}
