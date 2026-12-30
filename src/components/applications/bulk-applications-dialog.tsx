"use client";

import { useState } from "react";
import { BulkWindow, bulkCount } from "@/components/bulk-actions/bulk-window";
import { RecordPicker, type PickedRecord } from "@/components/common/record-picker";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { ApplicationFieldInputs, filledValues, type ApplicationFormField, type FieldValues } from "@/components/applications/application-field-inputs";
import { apiFetch } from "@/lib/api";
import type { BulkApplicationResult } from "@/lib/repositories/applications-postgres";

const NOTHING: ApplicationFormField[] = [], NO_MUST: ReadonlySet<string> = new Set(), NO_ERRORS = {};
const NOUN = ["application", "applications"] as const;
// A new stage starts the automations that wait for it before the answer comes, so fewer of those at a time.
const AT_ONCE = { owner: 50, stage: 10 };

/** One owner, or one stage, for the applications that are ticked. */
export function BulkApplicationsDialog({ kind, selected, resolveIds, stages, needs, onClose, onDone }: {
    kind: "owner" | "stage"; selected: number; resolveIds: () => Promise<string[]>; stages: string[]; /** By a stage's name: the fields it asks for, in any program. */ needs: Record<string, ApplicationFormField[]>; onClose: () => void; onDone: () => void;
}) {
    const [owner, setOwner] = useState<PickedRecord | null>(null);
    const [stage, setStage] = useState("");
    const [reason, setReason] = useState("");
    const [own, setOwn] = useState<FieldValues>({});
    const asked = kind === "stage" ? needs[stage] ?? NOTHING : NOTHING;
    const what = kind === "owner" ? "Change owner" : "Change stage";
    return (
        <BulkWindow
            title={`${what} of ${bulkCount(selected, NOUN)}`} confirm={what} noun={NOUN} selected={selected} resolveIds={resolveIds} perRequest={AT_ONCE[kind]}
            ready={kind === "owner" ? Boolean(owner) : Boolean(stage) && reason.trim().length >= 3}
            send={async (ids) => {
                const answer = await apiFetch<BulkApplicationResult>("/applications/bulk", { method: "POST", body: JSON.stringify({ ids, ...(kind === "owner" ? { ownerId: owner!.id } : { stageName: stage, customFields: filledValues(asked, own) }), reason: reason.trim() || undefined }) });
                return { changed: answer.changed, same: answer.same, refused: answer.refused.map(({ id, number, reason: why }) => ({ id, label: number, reason: why })), rest: [] };
            }}
            doneWords={kind === "owner" ? `given to ${owner?.label}` : `moved to ${stage}`}
            sameWords={kind === "owner" ? ["already had this owner", "already had this owner"] : ["was already in this stage", "were already in this stage"]}
            href={(id) => `/dashboard/applications/${id}`} onClose={onClose} onDone={onDone}
        >
            {kind === "owner" ? (
                <div className="space-y-1.5">
                    <Label htmlFor="bulk-application-owner">New owner</Label>
                    <RecordPicker id="bulk-application-owner" entity="user" value={owner?.id} allowClear={false} onChange={(_, record) => setOwner(record)} placeholder="Choose a person" />
                </div>
            ) : (
                <div className="space-y-1.5">
                    <Label htmlFor="bulk-application-stage">New stage</Label>
                    <Select value={stage} onValueChange={setStage}>
                        <SelectTrigger id="bulk-application-stage" className="w-full"><SelectValue placeholder="Choose a stage" /></SelectTrigger>
                        <SelectContent>{stages.map((name) => <SelectItem key={name} value={name}>{name}</SelectItem>)}</SelectContent>
                    </Select>
                    <p className="text-xs text-muted-foreground">An application stays where it is when its program has no stage with this name, or when the stage asks for documents, eligibility or fields that are missing.</p>
                    {asked.length ? (
                        <div className="space-y-2 rounded-lg border p-3">
                            <p className="text-sm">This stage asks for {asked.length === 1 ? "a field" : "fields"}. What you fill in here goes to the applications where it is still empty.</p>
                            <ApplicationFieldInputs fields={asked} must={NO_MUST} values={own} errors={NO_ERRORS} programId={null} onChange={setOwn} />
                        </div>
                    ) : null}
                </div>
            )}
            <div className="space-y-1.5">
                <Label htmlFor="bulk-application-reason">{kind === "owner" ? "Reason (optional)" : "Reason"}</Label>
                <Textarea id="bulk-application-reason" rows={2} maxLength={2000} value={reason} onChange={(event) => setReason(event.target.value)} />
            </div>
        </BulkWindow>
    );
}
