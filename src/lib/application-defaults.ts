// Application defaults. Client-safe: the create dialog and the server share them.
export type OwnerCandidate = { id: string; teamId: string | null; eligible: boolean; reportsToActor?: boolean };
export type ApplicationImplied = { leadId: string | null; opportunityId: string | null; programId: string | null };

// Owner = the record's owner (lead first, then opportunity), as long as the creator would still
// see the application afterwards; otherwise the creator.
export function pickApplicationOwner(candidates: Array<OwnerCandidate | null>, actor: { id: string; teamId?: string | null; access: "OWN" | "TEAM" | "ALL" }): string {
    for (const candidate of candidates) {
        if (!candidate?.eligible) continue;
        if (candidate.id === actor.id) return candidate.id;
        if (actor.access === "ALL" || candidate.reportsToActor) return candidate.id;
        if (actor.access === "TEAM" && actor.teamId && candidate.teamId === actor.teamId) return candidate.id;
    }
    return actor.id;
}

export type ApplicationForm = { leadId: string; programId: string; stageId: string; courseId: string; intakeId: string; opportunityId: string; requestKey: string };
export type ApplicationOptions = {
    programs: Array<{ id: string }>;
    stages: Array<{ id: string }>;
    courses: Array<{ id: string }>;
    intakes: Array<{ id: string }>;
    opportunities: Array<{ id: string }>;
    implied?: ApplicationImplied;
};

const only = (items: Array<{ id: string }>) => (items.length === 1 ? items[0].id : "");

// Fills empty fields only: what the record implies first, then any field with a single option.
export function applicationPrefill(form: ApplicationForm, options: ApplicationOptions): Partial<ApplicationForm> {
    const patch: Partial<ApplicationForm> = {};
    const implied = options.implied;
    if (!form.programId) {
        const programId = implied?.programId && options.programs.some((program) => program.id === implied.programId) ? implied.programId : only(options.programs);
        if (programId) patch.programId = programId;
    }
    // Stage, course and intake lists belong to the program already chosen.
    if (form.programId) {
        if (!form.stageId && only(options.stages)) patch.stageId = only(options.stages);
        if (!form.courseId && only(options.courses)) patch.courseId = only(options.courses);
        if (!form.intakeId && only(options.intakes)) patch.intakeId = only(options.intakes);
    } else if (patch.programId && options.stages.length) {
        if (only(options.stages)) patch.stageId = only(options.stages);
        if (only(options.courses)) patch.courseId = only(options.courses);
        if (only(options.intakes)) patch.intakeId = only(options.intakes);
    }
    if (!form.opportunityId) {
        let opportunityId = "";
        if (form.programId) {
            // The list is already limited to this lead and program, so it is the only safe source.
            opportunityId = implied?.opportunityId && options.opportunities.some((item) => item.id === implied.opportunityId) ? implied.opportunityId : only(options.opportunities);
        } else if (patch.programId) {
            // Program just chosen: the implied opportunity fits only if it is that program's.
            opportunityId = implied?.opportunityId && implied.programId === patch.programId ? implied.opportunityId : only(options.opportunities);
        } else {
            opportunityId = implied?.opportunityId || only(options.opportunities);
        }
        if (opportunityId) patch.opportunityId = opportunityId;
    }
    return patch;
}

// Implied values only hold for the lead and program still on the form; once the user moves to
// another program the implied opportunity (a different program's) must not come back.
export function impliedForForm(form: Pick<ApplicationForm, "leadId" | "programId">, implied: ApplicationImplied | undefined): ApplicationImplied | undefined {
    if (!implied) return implied;
    if (implied.leadId && form.leadId && implied.leadId !== form.leadId) return undefined;
    if (form.programId && implied.programId && form.programId !== implied.programId) return { ...implied, opportunityId: null };
    return implied;
}
