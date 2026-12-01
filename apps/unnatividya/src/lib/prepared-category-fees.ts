import type { CategoryFees } from "@/data/catalog";
import { isSaarcRow } from "@/lib/fee-group";

// Student-category fees prepared from the official program pages (latest check:
// docs/FACTS_RECHECK_2026-11-30.json). Loading only changes the unsaved proposal; an administrator
// still publishes it (next-phase plan §3, facts plan wave 1).
export type PreparedCategoryFees = {
  courseId: string; expectedFee: number; programUrl: string; categoryFees: CategoryFees;
};

export function formatCategoryFee(currency: "INR" | "USD", amount: number) {
  return currency === "INR" ? `₹${amount.toLocaleString("en-IN")}` : `US$${amount.toLocaleString("en-US")}`;
}

export function loadPreparedCategoryFees(content: Record<string, unknown>, draft: PreparedCategoryFees) {
  if (content.fee_inr !== draft.expectedFee) throw new Error("The course fee differs from the prepared Indian-applicant fee. Review the fee first.");
  const data = content.data as Record<string, unknown>;
  const sources = Array.isArray(data.sourceUrls) ? data.sourceUrls : [];
  // A SAARC row is entered by the administrator (facts plan Q4), never prepared: keep it.
  const current = data.categoryFees && typeof data.categoryFees === "object" ? data.categoryFees as Partial<CategoryFees> : undefined;
  const saarc = (current?.rows || []).filter(row => isSaarcRow(row) && !draft.categoryFees.rows.some(prepared => isSaarcRow(prepared)));
  return { ...content, data: { ...data,
    categoryFees: { ...draft.categoryFees, rows: [...draft.categoryFees.rows.map(row => ({ ...row })), ...saarc.map(row => ({ ...row }))], notes: [...(draft.categoryFees.notes || [])] },
    sourceUrls: [...new Set([...sources, draft.programUrl, draft.categoryFees.sourceUrl])],
    feeReview: { status: "NEEDS_REVIEW", checkedAt: draft.categoryFees.checkedAt, sourceUrl: draft.categoryFees.sourceUrl, notes: [`Base tuition per applicant category compared with ${draft.categoryFees.sourceLabel} and the program fee tab.`] },
  } };
}
