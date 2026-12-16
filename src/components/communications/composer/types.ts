import type { RichTextDoc } from "@/lib/communication-templates/block-document";

// Record email composer (piece 2): what GET /api/communications/compose/email answers (the server's
// ManualEmailContext, src/lib/server/manual-email.ts), and the composer's pure helpers. Client-safe.

export type ComposerRecordType = "LEAD" | "OPPORTUNITY";

export type ComposerTemplateOption = { id: string; name: string; locale: string | null; purpose: string; kind: "EDITABLE" | "DESIGNED"; subject: string | null };

export type ComposerFrom =
  | { mode: "PICK"; senders: Array<{ id: string; name: string; address: string }>; defaultSenderId: string | null }
  | { mode: "WORKSPACE_DEFAULT"; name: string | null; address: string | null }
  | { mode: "UNAVAILABLE"; message: string };

export type EmailComposerContext = {
  recipient: string | null;
  blocked: { code: "NO_EMAIL" | "DO_NOT_EMAIL" | "SUPPRESSED"; message: string } | null;
  route: "COMM_SERVICE" | "LEGACY";
  html: boolean;
  from: ComposerFrom;
  templates: ComposerTemplateOption[];
  approvalRequired: boolean;
};

export type TemplateRender =
  | { kind: "EDITABLE"; templateId: string; subject: string; body: RichTextDoc; unfilled: string[] }
  | { kind: "DESIGNED"; templateId: string; subject: string; previewHtml: string | null; masked: string[]; missing: string[] };

export type ComposerPreview = { subject: string; text: string; route: "COMM_SERVICE" | "LEGACY"; previewHtml: string | null };

export type SendOutcome =
  | { status: "PENDING_APPROVAL"; requestId: string }
  | { status: "QUEUED" | "SUPPRESSED"; route: "COMM_SERVICE" | "LEGACY"; messageRef: string | null };

/** Why "Send email" can't be used right now (null = it can). Shown next to the disabled button. */
export function sendEmailBlockedReason(state: { context: EmailComposerContext | null; loading: boolean; error: string | null }): string | null {
  if (state.error) return state.error;
  if (!state.context) return state.loading ? "Checking whether this record can be emailed…" : "Email isn't available for this record.";
  if (state.context.blocked) return state.context.blocked.message;
  return null;
}

/** The toast after a send. */
export function sendOutcomeMessage(outcome: SendOutcome): { tone: "success" | "warning"; text: string } {
  if (outcome.status === "PENDING_APPROVAL") return { tone: "success", text: "Email sent for approval. It goes out once an admin approves it." };
  if (outcome.status === "SUPPRESSED") return { tone: "warning", text: "The email wasn't sent: sending to this address or from this workspace is blocked right now." };
  return { tone: "success", text: outcome.route === "COMM_SERVICE" ? "Email queued. It appears on the timeline once it's sent." : "Email queued." };
}

/** The From picker's starting value: the person's default business sender, else the only one, else automatic. */
export function initialSenderId(from: ComposerFrom): string {
  if (from.mode !== "PICK") return "";
  if (from.defaultSenderId) return from.defaultSenderId;
  return from.senders.length === 1 ? from.senders[0].id : "";
}

export const AUTOMATIC_SENDER = "__automatic__";
export const NO_TEMPLATE = "__none__";
