import eligibilityIssues from "@/data/eligibility-review-issues.json";
import preparedEligibility from "@/data/prepared-eligibility-drafts.json";
import preparedFeesJson from "@/data/prepared-fee-corrections.json";
import preparedCategoryFees from "@/data/prepared-category-fees.json";
import preparedRecognition from "@/data/prepared-recognition.json";
import preparedCurricula from "@/data/prepared-curriculum-drafts.json";
import preparedProgramDetails from "@/data/prepared-program-details.json";
import preparedEligibilityRules from "@/data/prepared-eligibility-rules.json";
import type { PreparedDrafts } from "@/components/catalog-content-editor";
import type { EligibilityReviewIssue } from "@/components/eligibility-review-notice";
import type { PreparedCategoryFees } from "@/lib/prepared-category-fees";
import type { PreparedEligibility } from "@/lib/prepared-eligibility";
import type { PreparedEligibilityRules } from "@/lib/prepared-eligibility-rules";
import type { PreparedFeeCorrection } from "@/lib/prepared-fee-correction";
import type { PreparedProgramDetails } from "@/lib/prepared-program-details";
import type { PreparedRecognition } from "@/lib/prepared-recognition";
import type { PreparedCurriculumDraft } from "@/lib/prepared-curriculum";

// Source-checked facts prepared in the repository, offered as "Load …" buttons on a course's tabs.
export function preparedDraftsFor(courseId: string): PreparedDrafts {
  return {
    eligibilityDraft: (preparedEligibility as PreparedEligibility[]).find(draft => draft.courseId === courseId),
    eligibilityRuleDraft: (preparedEligibilityRules as PreparedEligibilityRules[]).find(draft => draft.courseId === courseId),
    feeCorrection: (preparedFeesJson as PreparedFeeCorrection[]).find(draft => draft.courseId === courseId),
    categoryFeeDraft: (preparedCategoryFees as PreparedCategoryFees[]).find(draft => draft.courseId === courseId),
    recognitionDraft: (preparedRecognition as PreparedRecognition[]).find(draft => draft.courseId === courseId),
    curriculumDraft: (preparedCurricula as PreparedCurriculumDraft[]).find(draft => draft.courseId === courseId),
    programDetailsDraft: (preparedProgramDetails as PreparedProgramDetails[]).find(draft => draft.courseId === courseId),
  };
}

export function eligibilityIssueFor(courseId: string) {
  return (eligibilityIssues as EligibilityReviewIssue[]).find(issue => issue.courseId === courseId);
}
