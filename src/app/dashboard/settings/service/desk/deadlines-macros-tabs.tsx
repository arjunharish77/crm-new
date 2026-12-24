"use client";

import { useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";
import { FormField } from "@/components/common/form-field";
import { SelectField } from "@/components/voice-bots/builder/select-field";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SelectItem } from "@/components/ui/select";
import { TableCell, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { channelLabel } from "@/lib/display/labels";
import { DeskDialog, DeskTable, RowActions, TabHeader, useDeskAction, useDeskDelete, useDeskList } from "./desk-shared";

const ANY = "__any__";
const NO_CHANNEL = "__none__";

/** 90 → "1 h 30 min", 1440 → "1 day": deadlines are saved in minutes and read in the largest unit. */
export function formatMinutes(minutes: number) {
    if (!Number.isFinite(minutes) || minutes <= 0) return "—";
    if (minutes % 1440 === 0) return `${minutes / 1440} ${minutes === 1440 ? "day" : "days"}`;
    if (minutes < 60) return `${minutes} min`;
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

type Named = { id: string; name: string };
type Deadline = { id: string; name: string; caseTypeId: string | null; casePriorityId: string | null; firstResponseMinutes: number; resolutionMinutes: number };

export function SlaPoliciesTab() {
    const list = useDeskList<Deadline>("/case-sla-policies", "The case deadlines couldn't be loaded.");
    const [types, setTypes] = useState<Named[]>([]);
    const [priorities, setPriorities] = useState<Named[]>([]);
    const [editing, setEditing] = useState<Deadline | "new" | null>(null);
    const remove = useDeskDelete("/case-sla-policies", "deadline", list.load);
    const add = () => setEditing("new");

    useEffect(() => {
        apiFetch<Named[]>("/case-types").then((data) => setTypes(Array.isArray(data) ? data : [])).catch(() => undefined);
        apiFetch<Named[]>("/case-priorities").then((data) => setPriorities(Array.isArray(data) ? data : [])).catch(() => undefined);
    }, []);

    const typeName = (id: string | null) => (id ? types.find((type) => type.id === id)?.name ?? "Unknown type" : "Any type");
    const priorityName = (id: string | null) => (id ? priorities.find((priority) => priority.id === id)?.name ?? "Unknown priority" : "Any priority");

    return (
        <>
            <TabHeader
                note="How fast a case must get its first reply and be resolved. The closest match wins: type and priority together, then one of them, then the workspace default. Time is counted round the clock from when the case is created."
                addLabel="Add deadline"
                onAdd={add}
            />
            <DeskTable list={list} columns={["Deadline", "Case type", "Priority", "First reply within", "Resolved within"]} empty="No case deadlines yet" addLabel="Add deadline" onAdd={add} exportName="Case deadlines">
                {list.rows.map((policy) => (
                    <TableRow key={policy.id}>
                        <TableCell className="w-full font-medium">{policy.name}</TableCell>
                        <TableCell>{typeName(policy.caseTypeId)}</TableCell>
                        <TableCell>{priorityName(policy.casePriorityId)}</TableCell>
                        <TableCell>{formatMinutes(policy.firstResponseMinutes)}</TableCell>
                        <TableCell>{formatMinutes(policy.resolutionMinutes)}</TableCell>
                        <TableCell><RowActions name={policy.name} onEdit={() => setEditing(policy)} onDelete={() => remove(policy, policy.name)} /></TableCell>
                    </TableRow>
                ))}
            </DeskTable>
            {editing ? <DeadlineDialog policy={editing === "new" ? null : editing} types={types} priorities={priorities} onClose={() => setEditing(null)} onSaved={list.load} /> : null}
        </>
    );
}

function DeadlineDialog({ policy, types, priorities, onClose, onSaved }: { policy: Deadline | null; types: Named[]; priorities: Named[]; onClose: () => void; onSaved: () => unknown }) {
    const [name, setName] = useState(policy?.name ?? "");
    const [typeId, setTypeId] = useState(policy?.caseTypeId ?? ANY);
    const [priorityId, setPriorityId] = useState(policy?.casePriorityId ?? ANY);
    const [firstResponseMinutes, setFirstResponseMinutes] = useState(String(policy?.firstResponseMinutes ?? 60));
    const [resolutionMinutes, setResolutionMinutes] = useState(String(policy?.resolutionMinutes ?? 1440));
    const [error, setError] = useState<string | null>(null);
    const { busy, run } = useDeskAction(onSaved);
    const dirty = name !== (policy?.name ?? "") || typeId !== (policy?.caseTypeId ?? ANY) || priorityId !== (policy?.casePriorityId ?? ANY)
        || firstResponseMinutes !== String(policy?.firstResponseMinutes ?? 60) || resolutionMinutes !== String(policy?.resolutionMinutes ?? 1440);
    const save = async () => {
        if (!name.trim()) return setError("Enter a name.");
        const body = JSON.stringify({
            name: name.trim(),
            caseTypeId: typeId === ANY ? null : typeId,
            casePriorityId: priorityId === ANY ? null : priorityId,
            firstResponseMinutes: Number(firstResponseMinutes) || 60,
            resolutionMinutes: Number(resolutionMinutes) || 1440,
        });
        const ok = await run(
            () => (policy ? apiFetch(`/case-sla-policies/${policy.id}`, { method: "PATCH", body }) : apiFetch("/case-sla-policies", { method: "POST", body })),
            policy ? "Deadline saved" : "Deadline added",
            "The deadline couldn't be saved",
        );
        if (ok) onClose();
    };
    return (
        <DeskDialog title={policy ? "Edit case deadline" : "Add case deadline"} maxWidth="sm" saving={busy} dirty={dirty} onClose={onClose} onSave={save}>
            <FormField id="case-deadline-name" label="Name" required error={error}>
                <Input autoFocus value={name} placeholder="e.g. Urgent fee queries" onChange={(event) => { setName(event.target.value); setError(null); }} />
            </FormField>
            <div className="grid gap-3 sm:grid-cols-2">
                <SelectField id="case-deadline-type" label="Case type" value={typeId} onValueChange={setTypeId}>
                    <SelectItem value={ANY}>Any type</SelectItem>
                    {types.map((type) => <SelectItem key={type.id} value={type.id}>{type.name}</SelectItem>)}
                </SelectField>
                <SelectField id="case-deadline-priority" label="Priority" value={priorityId} onValueChange={setPriorityId}>
                    <SelectItem value={ANY}>Any priority</SelectItem>
                    {priorities.map((priority) => <SelectItem key={priority.id} value={priority.id}>{priority.name}</SelectItem>)}
                </SelectField>
                <FormField id="case-deadline-first" label="First reply within (minutes)" help={formatMinutes(Number(firstResponseMinutes))}>
                    <Input type="number" min={1} className="w-32" value={firstResponseMinutes} onChange={(event) => setFirstResponseMinutes(event.target.value)} />
                </FormField>
                <FormField id="case-deadline-resolution" label="Resolved within (minutes)" help={formatMinutes(Number(resolutionMinutes))}>
                    <Input type="number" min={1} className="w-32" value={resolutionMinutes} onChange={(event) => setResolutionMinutes(event.target.value)} />
                </FormField>
            </div>
        </DeskDialog>
    );
}

type Macro = { id: string; name: string; channel: string | null; bodyTemplate?: string | null; requiresApprovalForExternalReply: boolean };

export function MacrosTab() {
    const list = useDeskList<Macro>("/case-macros", "The macros couldn't be loaded.");
    const [editing, setEditing] = useState<Macro | "new" | null>(null);
    const remove = useDeskDelete("/case-macros", "macro", list.load);
    const add = () => setEditing("new");
    return (
        <>
            <TabHeader note="Ready-made replies and notes an agent adds to a case with one click." addLabel="Add macro" onAdd={add} />
            <DeskTable list={list} columns={["Macro", "What it does", "Approval"]} empty="No macros yet" addLabel="Add macro" onAdd={add} exportName="Case macros">
                {list.rows.map((macro) => (
                    <TableRow key={macro.id}>
                        <TableCell className="w-full font-medium">{macro.name}</TableCell>
                        <TableCell>{macro.channel ? `Sends a reply by ${channelLabel(macro.channel)}` : "Adds an internal note"}</TableCell>
                        <TableCell>{macro.requiresApprovalForExternalReply ? "Needs a second admin" : "—"}</TableCell>
                        <TableCell><RowActions name={macro.name} onEdit={() => setEditing(macro)} onDelete={() => remove(macro, macro.name)} /></TableCell>
                    </TableRow>
                ))}
            </DeskTable>
            {editing ? <MacroDialog macro={editing === "new" ? null : editing} onClose={() => setEditing(null)} onSaved={list.load} /> : null}
        </>
    );
}

function MacroDialog({ macro, onClose, onSaved }: { macro: Macro | null; onClose: () => void; onSaved: () => unknown }) {
    const [name, setName] = useState(macro?.name ?? "");
    const [channel, setChannel] = useState(macro?.channel ?? NO_CHANNEL);
    const [bodyTemplate, setBodyTemplate] = useState(macro?.bodyTemplate ?? "");
    const [requiresApproval, setRequiresApproval] = useState(macro?.requiresApprovalForExternalReply ?? false);
    const [errors, setErrors] = useState<{ name?: string; body?: string }>({});
    const { busy, run } = useDeskAction(onSaved);
    const external = channel !== NO_CHANNEL;
    const dirty = name !== (macro?.name ?? "") || channel !== (macro?.channel ?? NO_CHANNEL) || bodyTemplate !== (macro?.bodyTemplate ?? "")
        || requiresApproval !== (macro?.requiresApprovalForExternalReply ?? false);
    const save = async () => {
        const problems = { name: name.trim() ? undefined : "Enter a name.", body: bodyTemplate.trim() ? undefined : "Write the text of the macro." };
        setErrors(problems);
        if (problems.name || problems.body) return;
        const body = JSON.stringify({
            name: name.trim(),
            bodyTemplate,
            channel: external ? channel : null,
            isInternalNote: !external,
            requiresApprovalForExternalReply: requiresApproval,
        });
        const ok = await run(
            () => (macro ? apiFetch(`/case-macros/${macro.id}`, { method: "PATCH", body }) : apiFetch("/case-macros", { method: "POST", body })),
            macro ? "Macro saved" : "Macro added",
            "The macro couldn't be saved",
        );
        if (ok) onClose();
    };
    return (
        <DeskDialog title={macro ? "Edit macro" : "Add macro"} maxWidth="sm" saving={busy} dirty={dirty} onClose={onClose} onSave={save}>
            <div className="grid gap-3 sm:grid-cols-2">
                <FormField id="case-macro-name" label="Name" required error={errors.name}>
                    <Input autoFocus value={name} placeholder="e.g. Ask for documents" onChange={(event) => { setName(event.target.value); setErrors((current) => ({ ...current, name: undefined })); }} />
                </FormField>
                <SelectField id="case-macro-channel" label="What it does" value={channel} onValueChange={setChannel}>
                    <SelectItem value={NO_CHANNEL}>Adds an internal note only</SelectItem>
                    <SelectItem value="EMAIL">Also replies by email</SelectItem>
                    <SelectItem value="WHATSAPP">Also replies by WhatsApp</SelectItem>
                    <SelectItem value="SMS">Also replies by SMS</SelectItem>
                </SelectField>
            </div>
            <FormField id="case-macro-body" label="Text" required error={errors.body} help={<>You can use <code>{"{{caseNumber}}"}</code>, <code>{"{{subject}}"}</code> and <code>{"{{requesterName}}"}</code>.</>}>
                <Textarea rows={5} value={bodyTemplate} onChange={(event) => { setBodyTemplate(event.target.value); setErrors((current) => ({ ...current, body: undefined })); }} />
            </FormField>
            {external ? (
                <div className="flex items-start gap-2">
                    <Checkbox id="case-macro-approval" className="mt-0.5" checked={requiresApproval} onCheckedChange={(checked) => setRequiresApproval(!!checked)} />
                    <Label htmlFor="case-macro-approval" className="font-normal leading-snug">A second admin must approve the reply before it is sent</Label>
                </div>
            ) : null}
        </DeskDialog>
    );
}
