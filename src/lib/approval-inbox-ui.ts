// My work › Approvals: what the reject dialog asks for and where "Review" goes, per inbox item.
// P3 WP-3O: engine email campaigns need a reason to reject (the decision answers REASON_REQUIRED without
// one, WP-3H), and are reviewed on their own Communications page, not on the Marketing list.

export type InboxItemForUi = {
  title: string;
  summary: string;
  reasonRequired?: boolean;
  reviewHref?: string;
};

export function rejectReasonRequest(item: InboxItemForUi) {
  const required = item.reasonRequired === true;
  return {
    title: `Reject ${item.title}?`,
    description: item.summary,
    label: required ? "Reason (required, shown to the requester)" : "Reason (optional, shown to the requester)",
    confirmLabel: "Reject",
    destructive: true,
    required,
  };
}

export function reviewHrefFor(item: InboxItemForUi, typeHref: string | null | undefined): string | null {
  if (item.reviewHref && item.reviewHref.startsWith("/dashboard/")) return item.reviewHref;
  return typeHref ?? null;
}
