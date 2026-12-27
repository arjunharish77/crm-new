// My work › Approvals: what the reject dialog asks for and where "Review" goes, per inbox item.
// P3 WP-3O: engine email campaigns need a reason to reject (the decision answers REASON_REQUIRED without
// one, WP-3H), and are reviewed on their own Communications page, not on the Marketing list.

/** The longest note kept with points that were turned down (GamificationPointsReview.note). */
export const POINTS_REVIEW_NOTE_MAX = 500;

export type InboxItemForUi = {
  entityType?: string;
  title: string;
  summary: string;
  reasonRequired?: boolean;
  reviewHref?: string;
};

export function rejectReasonRequest(item: InboxItemForUi) {
  const required = item.reasonRequired === true;
  const points = item.entityType === "POINTS_REVIEW";
  // Points are given by a rule: nobody asked for them, somebody earned them.
  const reader = points ? "the person" : "the requester";
  return {
    title: `Reject ${item.title}?`,
    description: item.summary,
    label: required ? `Reason (required, shown to ${reader})` : `Reason (optional, shown to ${reader})`,
    confirmLabel: "Reject",
    destructive: true,
    required,
    ...(points ? { validate: (value: string) => (value.length > POINTS_REVIEW_NOTE_MAX ? `Keep the reason to ${POINTS_REVIEW_NOTE_MAX} characters or fewer.` : null) } : {}),
  };
}

export function reviewHrefFor(item: InboxItemForUi, typeHref: string | null | undefined): string | null {
  if (item.reviewHref && item.reviewHref.startsWith("/dashboard/")) return item.reviewHref;
  return typeHref ?? null;
}
