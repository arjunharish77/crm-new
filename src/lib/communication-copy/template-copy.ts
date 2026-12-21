// Template wording shared by the template builder, the Settings approval card and the campaign composer
// (Piece 3 Batch C leftover, 21 Dec 2026: the builder's maps moved out of builder/issue-copy.ts, which
// re-exports them). Approval states, send blockers and link-tracking decisions in words; the builder's
// own validation sentences (tied to block locations) stay in builder/issue-copy.ts.

function humanise(code: string) {
  const words = code.toLowerCase().replace(/_/g, " ").trim();
  return words ? `${words.charAt(0).toUpperCase()}${words.slice(1)}` : "Something needs fixing";
}

export type ApprovalTone = "neutral" | "warning" | "success" | "danger";
export const TEMPLATE_APPROVAL_STATUS: Record<string, { label: string; tone: ApprovalTone }> = {
  DRAFT: { label: "Draft", tone: "neutral" },
  PENDING_APPROVAL: { label: "Waiting for approval", tone: "warning" },
  APPROVED: { label: "Approved", tone: "success" },
  REJECTED: { label: "Rejected", tone: "danger" },
};

export function templateApprovalStatusOf(status: string | null | undefined) {
  return TEMPLATE_APPROVAL_STATUS[String(status ?? "DRAFT")] ?? { label: humanise(String(status)), tone: "neutral" as const };
}

const BLOCKER_TEXT: Record<string, string> = {
  TEMPLATE_ARCHIVED: "Archived",
  TEMPLATE_PURPOSE_REQUIRED: "Choose a purpose",
  TEMPLATE_NOT_APPROVED: "Waiting for approval",
  TEMPLATE_REJECTED: "Rejected",
  TEMPLATE_HTML_NOT_RENDERED: "Save once to build the email",
  TEMPLATE_HTML_NOT_SANITIZED: "Save once to check the HTML",
};

export function templateBlockerText(code: string): string {
  return BLOCKER_TEXT[code] ?? humanise(code);
}

/** Blockers in words, without repeating what the approval badge already says. */
export function templateBlockerSummary(codes: readonly string[], status?: string | null): string {
  const shown = codes.filter((code) => !(code === "TEMPLATE_NOT_APPROVED" && status === "PENDING_APPROVAL") && !(code === "TEMPLATE_REJECTED" && status === "REJECTED"));
  return [...new Set(shown.map(templateBlockerText))].join(" · ");
}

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
