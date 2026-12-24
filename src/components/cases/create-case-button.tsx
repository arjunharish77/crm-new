"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { SelectItem } from "@/components/ui/select";
import { SelectField } from "@/components/voice-bots/builder/select-field";
import { PhoneText } from "@/components/common/phone-text";
import { initialCaseChoice, type CaseCreateOptions } from "@/lib/case-defaults";
import { StandardDialog } from "@/components/common/standard-dialog";
import { useEditorDismissGuard } from "@/hooks/use-editor-dismiss-guard";
import { LifeBuoy } from "lucide-react";
import { Slot } from "@radix-ui/react-slot";

interface CreateCaseButtonProps {
    relatedLeadId?: string;
    relatedOpportunityId?: string;
    requesterName?: string | null;
    requesterEmail?: string | null;
    requesterPhone?: string | null;
    trigger?: React.ReactNode;
    // Controlled: open from elsewhere (a record's "More" menu); then no trigger is rendered.
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
}

// "Create case" from a lead, an opportunity or the header (C10): linked to the record, with the
// student as requester (the server fills it from the lead when none is shown here), and Type
// and Priority starting on the workspace defaults.
export function CreateCaseButton({ relatedLeadId, relatedOpportunityId, requesterName, requesterEmail, requesterPhone, trigger, open: controlledOpen, onOpenChange }: CreateCaseButtonProps) {
    const router = useRouter();
    const [internalOpen, setInternalOpen] = useState(false);
    const controlled = controlledOpen !== undefined;
    const open = controlled ? controlledOpen : internalOpen;
    const setOpen = (next: boolean) => (controlled ? onOpenChange?.(next) : setInternalOpen(next));
    const [submitting, setSubmitting] = useState(false);
    const [subject, setSubject] = useState("");
    const [subjectError, setSubjectError] = useState<string | null>(null);
    const [description, setDescription] = useState("");
    const [options, setOptions] = useState<CaseCreateOptions | null>(null);
    const [optionsError, setOptionsError] = useState(false);
    const subjectRef = useRef<HTMLInputElement>(null);
    const [choice, setChoice] = useState({ typeId: "", priorityId: "" });

    // A draft belongs to the record it was started on: start empty each time the dialog opens.
    useEffect(() => {
        if (!open) return;
        setSubject("");
        setSubjectError(null);
        setDescription("");
    }, [open, relatedLeadId, relatedOpportunityId]);

    useEffect(() => {
        if (!open) return;
        let active = true;
        setOptionsError(false);
        apiFetch<CaseCreateOptions>("/cases/options")
            .then((value) => { if (!active) return; setOptions(value); setChoice(initialCaseChoice(value)); })
            .catch(() => { if (active) setOptionsError(true); });
        return () => { active = false; };
    }, [open]);

    const handleCreate = async () => {
        if (!subject.trim()) {
            setSubjectError("Enter a subject");
            subjectRef.current?.focus();
            return;
        }
        setSubmitting(true);
        try {
            const created = await apiFetch<any>("/cases", {
                method: "POST",
                body: JSON.stringify({
                    subject: subject.trim(),
                    description: description || null,
                    typeId: choice.typeId || null,
                    priorityId: choice.priorityId || null,
                    relatedLeadId: relatedLeadId || null,
                    relatedOpportunityId: relatedOpportunityId || null,
                    requesterName: requesterName || null,
                    requesterEmail: requesterEmail || null,
                    requesterPhone: requesterPhone || null,
                }),
            });
            toast.success(`Case #${created.caseNumber} created`);
            setOpen(false);
            setSubject("");
            setDescription("");
            router.push(`/dashboard/cases/${created.id}`);
        } catch (error: any) {
            toast.error(error?.message || "Couldn't create the case");
        } finally {
            setSubmitting(false);
        }
    };

    // Asks before a started case is thrown away (Cancel, Escape or a click outside).
    const canDismiss = useEditorDismissGuard(open && !!(subject.trim() || description.trim()), open && submitting);
    const requestClose = () => { if (canDismiss(requestClose)) setOpen(false); };

    return (
        <>
            {/* Slot, not a <span onClick> (UI/UX plan gap check D6). */}
            {controlled ? null : (
                <Slot onClick={() => setOpen(true)}>
                    {trigger ?? (
                        <Button variant="outline">
                            <LifeBuoy className="size-4" />
                            Create case
                        </Button>
                    )}
                </Slot>
            )}
            <StandardDialog
                open={open}
                onClose={requestClose}
                title="Create case"
                icon={<LifeBuoy className="size-5" />}
                maxWidth="xs"
                actions={
                    <>
                        <Button variant="ghost" onClick={requestClose} disabled={submitting}>Cancel</Button>
                        <Button onClick={handleCreate} disabled={submitting}>
                            {submitting ? "Creating…" : "Create case"}
                        </Button>
                    </>
                }
            >
                <div className="space-y-3">
                    {requesterName ? (
                        <p className="text-sm text-muted-foreground">
                            Requester: <span className="font-medium text-foreground">{requesterName}</span>
                            {requesterPhone ? <> · <PhoneText value={requesterPhone} /></> : null}
                            {requesterEmail ? <> · {requesterEmail}</> : null}
                        </p>
                    ) : null}
                    <div className="space-y-1.5">
                        <Label htmlFor="create-case-subject">Subject<span aria-hidden className="text-destructive"> *</span></Label>
                        <Input id="create-case-subject" ref={subjectRef} value={subject} aria-required aria-invalid={subjectError ? true : undefined} aria-describedby={subjectError ? "create-case-subject-error" : undefined} onChange={(e) => { setSubject(e.target.value); setSubjectError(null); }} placeholder="Brief summary of the issue" />
                        {subjectError ? <p id="create-case-subject-error" className="text-xs text-destructive">{subjectError}</p> : null}
                    </div>
                    <div className="grid gap-3 sm:grid-cols-2">
                        <SelectField id="create-case-type" label="Type" value={choice.typeId || undefined} onValueChange={(typeId) => setChoice((current) => ({ ...current, typeId }))} placeholder={optionsError ? "Default type" : "Choose a type"} disabled={!options}>
                            {(options?.types ?? []).map((type) => <SelectItem key={type.id} value={type.id}>{type.name}</SelectItem>)}
                        </SelectField>
                        <SelectField id="create-case-priority" label="Priority" value={choice.priorityId || undefined} onValueChange={(priorityId) => setChoice((current) => ({ ...current, priorityId }))} placeholder={optionsError ? "Default priority" : "Choose a priority"} disabled={!options}>
                            {(options?.priorities ?? []).map((priority) => <SelectItem key={priority.id} value={priority.id}>{priority.name}</SelectItem>)}
                        </SelectField>
                    </div>
                    {optionsError ? <p className="text-xs text-muted-foreground">Type and priority couldn&apos;t be loaded; the workspace defaults will be used.</p> : null}
                    <div className="space-y-1.5">
                        <Label htmlFor="create-case-description">Description</Label>
                        <Textarea id="create-case-description" rows={3} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="More detail about the request" />
                    </div>
                </div>
            </StandardDialog>
        </>
    );
}
