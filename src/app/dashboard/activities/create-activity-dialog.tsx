'use client';

import React, { useState } from "react";
import { History, Pencil } from "lucide-react";
import { Button } from "@/components/ui/button";
import { StandardDialog } from "@/components/common/standard-dialog";
import { CreateTaskDialog } from "@/components/tasks/create-task-dialog";
import { emitRecordsChanged } from "@/lib/records-events";
import { ActivityForm } from "./activity-form";
import { Slot } from "@radix-ui/react-slot";

type SavedActivity = { id: string; leadId?: string | null; opportunityId?: string | null; lead?: { name?: string | null } | null; opportunity?: { title?: string | null } | null };

interface CreateActivityDialogProps {
    onSuccess: () => void;
    defaultLeadId?: string;
    defaultOpportunityId?: string;
    trigger?: React.ReactNode;
    open?: boolean; // Controlled
    onOpenChange?: (open: boolean) => void; // Controlled
}

export function CreateActivityDialog({
    onSuccess,
    defaultLeadId,
    defaultOpportunityId,
    trigger,
    open: controlledOpen,
    onOpenChange: setControlledOpen
}: CreateActivityDialogProps) {
    const [internalOpen, setInternalOpen] = useState(false);
    // The saved activity a task is being added for. The page is told once that window closes too,
    // because some pages take this whole component away as soon as they hear about the activity.
    const [taskFor, setTaskFor] = useState<SavedActivity | null>(null);

    // Use controlled state if provided, otherwise internal
    const isControlled = controlledOpen !== undefined;
    const open = isControlled ? controlledOpen : internalOpen;
    const setOpen = isControlled ? setControlledOpen! : setInternalOpen;

    const handleOpen = () => setOpen(true);
    const handleClose = () => setOpen(false);
    const finish = () => {
        setTaskFor(null);
        handleClose();
        onSuccess();
    };

    return (
        <>
            {trigger ? (
                // Slot, not a wrapping <div onClick>: the trigger keeps its own button semantics and
                // keyboard behaviour (UI/UX plan gap check D6).
                <Slot onClick={handleOpen}>{trigger}</Slot>
            ) : (
                <Button onClick={handleOpen}>
                    <History className="size-4" />
                    Log activity
                </Button>
            )}

            <StandardDialog
                open={open && !taskFor}
                onClose={handleClose}
                title="Log activity"
                subtitle="Record an interaction with a lead or opportunity"
                icon={<History className="size-4" />}
            >
                <div className="py-2">
                    <ActivityForm
                        initialData={{
                            leadId: defaultLeadId || "",
                            opportunityId: defaultOpportunityId || ""
                        }}
                        onSuccess={(saved: SavedActivity, { addTask }) => {
                            if (addTask) setTaskFor(saved);
                            else finish();
                        }}
                        onCancel={handleClose}
                    />
                </div>
            </StandardDialog>

            {taskFor ? (
                <CreateTaskDialog
                    open
                    onClose={finish}
                    onCreated={() => emitRecordsChanged("task")}
                    leadId={taskFor.leadId}
                    opportunityId={taskFor.opportunityId}
                    activityId={taskFor.id}
                    recordName={taskFor.opportunity?.title || taskFor.lead?.name}
                />
            ) : null}
        </>
    );
}

// Correcting an activity someone logged by hand, from a record's activity list.
export function EditActivityDialog({ activity, onClose, onSaved }: { activity: { id: string } & Record<string, unknown>; onClose: () => void; onSaved: () => void }) {
    // The form starts over when this changes, so it stays the same while the window is open.
    const [initialData] = useState(activity);
    return (
        <StandardDialog open onClose={onClose} title="Edit activity" subtitle="The change is kept in the activity's history" icon={<Pencil className="size-4" />}>
            <div className="py-2"><ActivityForm initialData={initialData} onSuccess={onSaved} onCancel={onClose} /></div>
        </StandardDialog>
    );
}
