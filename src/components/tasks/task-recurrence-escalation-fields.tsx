"use client";

import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { RecurrenceRule } from "@/components/tasks/task-form";

export type { RecurrenceRule };

export type RecurrenceEscalationValue = {
    recurrenceRule: RecurrenceRule | null;
    escalateAfterMinutes: number | null;
    escalateToUserId: string | null;
};

interface TaskRecurrenceEscalationFieldsProps {
    value: RecurrenceEscalationValue;
    onChange: (value: RecurrenceEscalationValue) => void;
    users: Array<{ id: string; name?: string | null; email?: string | null }>;
}

const NONE_FREQUENCY = "__none__";
const NONE_USER = "__none__";

// Repeat and escalation, as cells of the task window's two-column grid (the window supplies the grid).
// "Based on" shows only for a task that repeats; the two escalation boxes always start a new row.
export function TaskRecurrenceEscalationFields({ value, onChange, users }: TaskRecurrenceEscalationFieldsProps) {
    const rule = value.recurrenceRule;
    const escalateToListed = !value.escalateToUserId || users.some((user) => user.id === value.escalateToUserId);

    return (
        <>
            <div className="min-w-0 space-y-1.5">
                <Label htmlFor="task-repeat">Repeat</Label>
                <Select
                    value={rule?.frequency ?? NONE_FREQUENCY}
                    onValueChange={(frequency) =>
                        onChange({
                            ...value,
                            recurrenceRule: frequency === NONE_FREQUENCY ? null : { anchor: "DUE_DATE", ...rule, frequency: frequency as RecurrenceRule["frequency"] },
                        })
                    }
                >
                    <SelectTrigger id="task-repeat" className="w-full"><SelectValue /></SelectTrigger>
                    <SelectContent>
                        <SelectItem value={NONE_FREQUENCY}>Does not repeat</SelectItem>
                        <SelectItem value="DAILY">Daily</SelectItem>
                        <SelectItem value="WEEKLY">Weekly</SelectItem>
                        <SelectItem value="MONTHLY">Monthly</SelectItem>
                    </SelectContent>
                </Select>
            </div>
            {rule && (
                <div className="min-w-0 space-y-1.5 sm:col-span-2">
                    <Label htmlFor="task-repeat-anchor">Repeat based on</Label>
                    <Select
                        value={rule.anchor ?? "DUE_DATE"}
                        onValueChange={(anchor) => onChange({ ...value, recurrenceRule: { ...rule, anchor: anchor as RecurrenceRule["anchor"] } })}
                    >
                        <SelectTrigger id="task-repeat-anchor" aria-describedby="task-repeat-help" className="w-full"><SelectValue /></SelectTrigger>
                        <SelectContent>
                            <SelectItem value="DUE_DATE">The due date (the same day each time)</SelectItem>
                            <SelectItem value="COMPLETION_DATE">The day it is finished</SelectItem>
                        </SelectContent>
                    </Select>
                    <p id="task-repeat-help" className="text-xs text-muted-foreground">Completing or skipping this task creates the next one.</p>
                </div>
            )}
            <div className="min-w-0 space-y-1.5 sm:col-start-1">
                <Label htmlFor="task-escalate-after">Escalate if not done after (minutes)</Label>
                <Input
                    id="task-escalate-after"
                    type="number"
                    min={0}
                    placeholder="No escalation"
                    aria-describedby="task-escalate-help"
                    value={value.escalateAfterMinutes ?? ""}
                    onChange={(e) => onChange({ ...value, escalateAfterMinutes: e.target.value ? Number(e.target.value) : null })}
                />
            </div>
            <div className="min-w-0 space-y-1.5">
                <Label htmlFor="task-escalate-to">Escalate to</Label>
                <Select
                    value={value.escalateToUserId ?? NONE_USER}
                    onValueChange={(userId) => onChange({ ...value, escalateToUserId: userId === NONE_USER ? null : userId })}
                >
                    <SelectTrigger id="task-escalate-to" className="w-full"><SelectValue placeholder="No one" /></SelectTrigger>
                    <SelectContent>
                        <SelectItem value={NONE_USER}>No one</SelectItem>
                        {users.map((user) => (
                            <SelectItem key={user.id} value={user.id}>{user.name || user.email || "User"}</SelectItem>
                        ))}
                        {!escalateToListed && value.escalateToUserId ? <SelectItem value={value.escalateToUserId}>Current person</SelectItem> : null}
                    </SelectContent>
                </Select>
            </div>
            <p id="task-escalate-help" className="-mt-1.5 text-xs text-muted-foreground sm:col-span-2">The minutes count from when the reminder goes out, not from the due date.</p>
        </>
    );
}
