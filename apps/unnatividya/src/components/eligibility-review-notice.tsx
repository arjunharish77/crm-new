export type EligibilityReviewIssue = {
  courseId: string; checkedAt: string; title: string; summary: string; requiredReview: string;
  sources: { label: string; url: string }[];
};

export function EligibilityReviewNotice({ issue, hasPreparedCorrection = false }: { issue: EligibilityReviewIssue; hasPreparedCorrection?: boolean }) {
  return <aside className="admin-notice" aria-labelledby="eligibility-review-title">
    <h2 id="eligibility-review-title">Eligibility evidence needs review</h2>
    <strong>{issue.title}</strong>
    <p>Evidence checked {issue.checkedAt}. {issue.summary}</p>
    <p>{issue.requiredReview}</p>
    <ul>{issue.sources.map(source => <li key={source.url}>
      <a href={source.url} target="_blank" rel="noopener noreferrer">{source.label}</a>
    </li>)}</ul>
    <p>{hasPreparedCorrection ? "A prepared free-text correction exists, but this evidence conflict must be resolved before publishing it. The limited structured checker rule leaves disputed routes at university confirmation." : "No prepared eligibility correction is available for this record. Edit the eligibility by hand for confirmed information, and note the source and admission session in the draft note."}</p>
  </aside>;
}
