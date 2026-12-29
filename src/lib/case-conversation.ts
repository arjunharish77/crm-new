// A case's comments and who it was assigned to, in the order they happened (29 Dec 2026).

export type CaseComment = { id: string; authorId: string | null; body: string; isInternal: boolean; createdAt: string; delivery?: string | null };
export type CaseAssignment = { id: string; assignedToId: string | null; assignedById?: string | null; reason?: string | null; assignedAt: string };
export type CaseLine = { kind: "comment"; id: string; at: string; comment: CaseComment } | { kind: "assigned"; id: string; at: string; assignment: CaseAssignment };

const time = (value: string) => new Date(value).getTime();

export function caseLines(comments: readonly CaseComment[], assignments: readonly CaseAssignment[]): CaseLine[] {
    return [
        ...assignments.map((assignment): CaseLine => ({ kind: "assigned", id: assignment.id, at: assignment.assignedAt, assignment })),
        ...comments.map((comment): CaseLine => ({ kind: "comment", id: comment.id, at: comment.createdAt, comment })),
    ].sort((a, b) => time(a.at) - time(b.at));
}

/** The deadline that comes next: the first answer until it is given, then the solution. Null when neither counts. */
export function nextCaseDeadline(record: { firstResponseDueAt?: string | null; firstRespondedAt?: string | null; resolutionDueAt?: string | null; resolvedAt?: string | null }): { what: "First response" | "Resolution"; at: string } | null {
    if (record.resolvedAt) return null;
    if (record.firstResponseDueAt && !record.firstRespondedAt) return { what: "First response", at: record.firstResponseDueAt };
    return record.resolutionDueAt ? { what: "Resolution", at: record.resolutionDueAt } : null;
}
