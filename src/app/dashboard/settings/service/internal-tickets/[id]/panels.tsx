"use client";

import Link from "next/link";
import { FormField } from "@/components/common/form-field";
import { Section } from "@/components/common/section";
import { ChoiceList } from "@/components/targets/choice-list";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SelectItem } from "@/components/ui/select";
import { SelectField } from "@/components/voice-bots/builder/select-field";
import {
    minutesForPriority, readCategoryConfig, SHARE_METHOD_LABELS, SHARE_METHODS, TICKET_VISIBILITIES, VISIBILITY_LABELS, type TargetKind,
} from "@/lib/internal-tickets/category";
import type { SettingsCategory } from "@/lib/internal-tickets/types";
import type { TicketSettings } from "@/lib/server/internal-tickets/categories";
import { dayLength, minutesOf, shownParts, timeText, visibilityChange, type CategoryDraft, type FieldErrors } from "../category-draft";
import { ChoiceRows, DurationField, ErrorLine, Notice, peopleOptions, SwitchRow, UnavailablePeople } from "../parts";

export type PanelProps = {
    draft: CategoryDraft; change: (patch: Partial<CategoryDraft>) => void;
    /** Removes the messages under these paths. */
    clear: (...paths: string[]) => void;
    errors: FieldErrors; category: SettingsCategory | null; settings: TicketSettings; userId: string | null;
    lost: { card: boolean; questions: boolean };
};

const choices = <T extends string>(values: readonly T[], labels: Record<T, { label: string; description: string }>) => values.map((value) => ({ value, ...labels[value] }));

export function GeneralPanel({ draft, change, clear, errors, category, settings, userId }: PanelProps) {
    const effect = visibilityChange(category?.visibility ?? null, draft.visibility);
    const options = peopleOptions(settings, category?.named ?? []);
    return (
        <>
            <Section layout="split" id="category-name" title="Name and description" description="Staff see both when they choose a category.">
                <FormField id="category-name-input" label="Name" required error={errors.name}><Input value={draft.name} maxLength={80} onChange={(event) => { change({ name: event.target.value }); clear("name"); }} placeholder="Fees and accounts" /></FormField>
                <FormField id="category-description" label="Description" error={errors.description}><Input value={draft.description} maxLength={300} onChange={(event) => { change({ description: event.target.value }); clear("description"); }} placeholder="Fee corrections, receipts and refunds" /></FormField>
                <SwitchRow id="category-active" label="Staff can raise tickets in it" help="Off: tickets already raised stay, but nobody can raise a new one." checked={draft.isActive} onChange={(isActive) => change({ isActive })} />
            </Section>
            <Section layout="split" id="category-visibility" title="Who can see its tickets" description="Counts for the ticket, its chat and its files.">
                <ChoiceRows name="visibility" label="Who can see its tickets" value={draft.visibility} onChange={(visibility) => { change({ visibility }); clear("namedUserIds", "visibility"); }} options={choices(TICKET_VISIBILITIES, VISIBILITY_LABELS)} />
                {draft.visibility === "PRIVATE" ? (
                    <>
                        <div className="space-y-1">
                            <p className="text-sm font-medium">People who can open every ticket in it</p>
                            <ChoiceList label="People who can open every ticket in it" placeholder="Choose people" options={options} value={draft.namedUserIds} onChange={(namedUserIds) => { change({ namedUserIds }); clear("namedUserIds"); }} invalid={!!errors.namedUserIds} />
                            <ErrorLine>{errors.namedUserIds}</ErrorLine>
                        </div>
                        <UnavailablePeople settings={settings} chosenBefore={category?.named ?? []} value={draft.namedUserIds} />
                        <Notice>
                            Admins who aren&apos;t named here can&apos;t open these tickets.{userId && !draft.namedUserIds.includes(userId) ? " That includes you." : ""} Changes to this list are kept in the audit log.
                        </Notice>
                    </>
                ) : null}
                {effect === "stricter" && category?.tickets ? <Notice>This also applies to {category.tickets === 1 ? "the ticket" : `all ${category.tickets.toLocaleString()} tickets`} already in this category.</Notice> : null}
                {effect === "opener" ? <Notice tone="info">This is for new tickets only. Tickets already raised stay as they are.</Notice> : null}
            </Section>
        </>
    );
}

const KINDS: Array<{ kind: TargetKind; label: string; placeholder: string }> = [
    { kind: "USER", label: "People", placeholder: "Choose people" },
    { kind: "TEAM", label: "Teams", placeholder: "Choose teams" },
    { kind: "GROUP", label: "Sales groups", placeholder: "Choose sales groups" },
];

export function PeoplePanel({ draft, change, clear, errors, category, settings }: PanelProps) {
    const before = (kind: TargetKind) => (category?.targets ?? []).filter((target) => target.kind === kind);
    const peopleBefore = before("USER").map((target) => ({ id: target.targetId, name: target.name }));
    const groupOptions = (groups: TicketSettings["teams"], kind: TargetKind) => [
        ...groups.map((group) => ({ id: group.id, label: `${group.name} (${group.people === 1 ? "1 person" : `${group.people.toLocaleString()} people`})` })),
        ...before(kind).filter((target) => !groups.some((group) => group.id === target.targetId)).map((target) => ({ id: target.targetId, label: `${target.name} (switched off)` })),
    ];
    const options: Record<TargetKind, Array<{ id: string; label: string }>> = {
        USER: peopleOptions(settings, peopleBefore),
        TEAM: groupOptions(settings.teams, "TEAM"),
        GROUP: groupOptions(settings.groups, "GROUP"),
    };
    const choose = (kind: TargetKind, ids: string[]) => {
        change({ targets: KINDS.flatMap(({ kind: one }) => one !== kind
            ? draft.targets.filter((target) => target.kind === one)
            : ids.map((targetId) => draft.targets.find((target) => target.kind === kind && target.targetId === targetId) ?? { kind, targetId, weight: "1" })) });
        clear("targets", "namedUserIds");
    };
    const setWeight = (index: number, weight: string) => { change({ targets: draft.targets.map((target, at) => (at === index ? { ...target, weight } : target)) }); clear(`targets.${index}`); };
    // A skill chosen earlier that nobody has any more stays visible, so it can be changed.
    const skills = draft.skill && !settings.skills.includes(draft.skill) ? [...settings.skills, draft.skill] : settings.skills;
    return (
        <>
            <Section layout="split" id="category-people" title="Who works on it" description={draft.visibility === "PRIVATE" ? "New tickets are shared out among them. The category is private, so each sees only the tickets they work on." : "They see its tickets, and new ones are shared out among them."}>
                <div className="grid gap-3 sm:grid-cols-3">
                    {KINDS.map(({ kind, label, placeholder }) => (
                        <div key={kind} className="min-w-0 space-y-1">
                            <p className="text-sm font-medium">{label}</p>
                            <ChoiceList label={label} placeholder={options[kind].length ? placeholder : "None yet"} options={options[kind]} value={draft.targets.filter((target) => target.kind === kind).map((target) => target.targetId)} onChange={(ids) => choose(kind, ids)} />
                        </div>
                    ))}
                </div>
                <ErrorLine>{errors.targets}</ErrorLine>
                <UnavailablePeople settings={settings} chosenBefore={peopleBefore} value={draft.targets.filter((target) => target.kind === "USER").map((target) => target.targetId)} />
                {draft.targets.length ? null : <Notice>Nobody works on this category yet. Its tickets wait without a person until you choose someone.</Notice>}
            </Section>
            <Section layout="split" id="category-sharing" title="How new tickets are shared out" description="The person who raised a ticket gets it only when nobody else works on the category.">
                <ChoiceRows name="method" label="How new tickets are shared out" value={draft.method} onChange={(method) => { change({ method }); clear("config.sharing"); }} options={choices(SHARE_METHODS, SHARE_METHOD_LABELS)} />
                {draft.method === "SKILL" ? (
                    skills.length ? (
                        <SelectField id="category-skill" label="Skill" required error={errors["config.sharing.skill"]} value={draft.skill ?? undefined} onValueChange={(skill) => { change({ skill }); clear("config.sharing.skill"); }} placeholder="Choose a skill" className="max-w-72">
                            {skills.map((skill) => <SelectItem key={skill} value={skill}>{settings.skills.includes(skill) ? skill : `${skill} (nobody has it)`}</SelectItem>)}
                        </SelectField>
                    ) : (
                        <>
                            <Notice>Nobody has a skill yet. Add skills to people in <Link href="/dashboard/settings/access/users" className="underline underline-offset-2">Users</Link>, or share tickets out another way.</Notice>
                            <ErrorLine>{errors["config.sharing.skill"]}</ErrorLine>
                        </>
                    )
                ) : null}
                {draft.method === "NONE" && draft.visibility === "PRIVATE" ? <Notice>This category is private, so only the people named under General see a ticket that waits for someone to take it.</Notice> : null}
                {shownParts(draft).weights && draft.targets.length ? (
                    <div className="space-y-1">
                        <p className="text-sm font-medium">Share</p>
                        <ul className="divide-y rounded-lg border">
                            {draft.targets.map((target, index) => {
                                const name = options[target.kind].find((option) => option.id === target.targetId)?.label ?? "Deleted";
                                const error = errors[`targets.${index}.weight`];
                                return (
                                    <li key={`${target.kind}-${target.targetId}`} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-1.5">
                                        <Label htmlFor={`share-${index}`} className="min-w-0 flex-1 font-normal"><span className="truncate">{name}</span></Label>
                                        <Input id={`share-${index}`} type="number" min={1} max={100} inputMode="numeric" value={target.weight} aria-label={`Share of ${name}`} aria-invalid={error ? true : undefined} aria-describedby={error ? `share-${index}-error` : undefined} onChange={(event) => setWeight(index, event.target.value)} className="w-20" />
                                        {error ? <p id={`share-${index}-error`} className="w-full text-xs text-destructive">{error}</p> : null}
                                    </li>
                                );
                            })}
                        </ul>
                        <p className="text-xs text-muted-foreground">Someone with 2 gets twice as many as someone with 1. A team&apos;s number counts for each person in it; for someone in two places the bigger one counts.</p>
                    </div>
                ) : null}
                {draft.method === "NONE" ? null : <SwitchRow id="category-available" label="Only people who are available" help="People marked as away get no new tickets. If everyone is away, a ticket waits until someone is back." checked={draft.onlyAvailable} onChange={(onlyAvailable) => change({ onlyAvailable })} />}
            </Section>
        </>
    );
}

export function RaisingPanel({ draft, change, clear, errors, category, settings }: PanelProps) {
    return (
        <>
            <Section layout="split" id="category-choose" title="Choosing the person" description="Off: the CRM decides who gets each ticket.">
                <SwitchRow id="category-raiser-chooses" label="Staff can choose who gets their ticket" help="They choose from the people who work on this category, and see who is away." checked={draft.raiserChooses} onChange={(raiserChooses) => change({ raiserChooses })} />
            </Section>
            <Section layout="split" id="category-approval" title="Approval" description="A ticket goes to the team only after someone says yes. One yes is enough.">
                <ChoiceRows
                    name="approval" label="Approval" value={draft.approval}
                    onChange={(approval) => { change({ approval }); clear("approverIds", "config.approval"); }}
                    options={[
                        { value: "OFF", label: "Not needed", description: "Every ticket goes to the team at once." },
                        { value: "MANAGER", label: "Their manager", description: "The manager of the person the ticket is for." },
                        { value: "PEOPLE", label: "People you choose", description: "Any one of them can approve it." },
                    ]}
                />
                {draft.approval === "PEOPLE" ? (
                    <div className="space-y-1">
                        <p className="text-sm font-medium">Who can approve</p>
                        <ChoiceList label="Who can approve" placeholder="Choose people" options={peopleOptions(settings, category?.approvers ?? [])} value={draft.approverIds} onChange={(approverIds) => { change({ approverIds }); clear("approverIds"); }} invalid={!!errors.approverIds} />
                        <ErrorLine>{errors.approverIds}</ErrorLine>
                        <UnavailablePeople settings={settings} chosenBefore={category?.approvers ?? []} value={draft.approverIds} />
                    </div>
                ) : null}
                {draft.approval === "OFF" ? null : (
                    <>
                        <FormField id="category-remind" label="Remind them after (hours)" error={errors["config.approval.remindAfterHours"]} className="max-w-72">
                            <Input type="number" min={1} max={336} inputMode="numeric" value={draft.remindAfterHours} onChange={(event) => { change({ remindAfterHours: event.target.value }); clear("config.approval.remindAfterHours"); }} className="w-20" />
                        </FormField>
                        <p className="text-xs text-muted-foreground">
                            {draft.visibility === "PRIVATE" ? "Nobody approves their own ticket. If there is nobody to ask, the ticket can't be raised: this category is private, so admins aren't asked instead." : "Nobody approves their own ticket. If there is nobody to ask, the admins are asked."}
                        </p>
                    </>
                )}
            </Section>
        </>
    );
}

export function DeadlinesPanel({ draft, change, clear, errors, settings }: PanelProps) {
    const day = dayLength(draft.workingHours, settings.workingHours);
    const hasDeadline = shownParts(draft).deadlines;
    const [reply, solve] = [minutesOf(draft.firstReply, day), minutesOf(draft.solve, day)];
    // What a more urgent ticket gets, by the rule the server uses.
    const example = (priority: "HIGH" | "URGENT", percent: string) => {
        const share = { ...readCategoryConfig({}).deadlines, highPercent: Number(percent), urgentPercent: Number(percent) };
        const part = (label: string, whole: number | null) => (whole && whole >= 5 ? `${label} in ${timeText(minutesForPriority(whole, priority, share)!, day)}` : null);
        return Number(percent) >= 5 && Number(percent) <= 100 ? [part("First reply", reply), part("solved", solve)].filter(Boolean).join(", ").replace(/^s/, "S") || undefined : undefined;
    };
    return (
        <>
            <Section layout="split" id="category-deadlines" title="Deadlines" description="Leave a time empty for no deadline. The clock stops while a ticket waits for the person who raised it.">
                <div className="flex flex-wrap items-start gap-x-6 gap-y-3">
                    <DurationField id="category-first-reply" label="First reply within" value={draft.firstReply} placeholder="None" error={errors["config.deadlines.firstReplyMinutes"]} onChange={(firstReply) => { change({ firstReply }); clear("config.deadlines.firstReplyMinutes"); }} />
                    <DurationField id="category-solve" label="Solved within" value={draft.solve} placeholder="None" error={errors["config.deadlines.solveMinutes"]} onChange={(solved) => { change({ solve: solved }); clear("config.deadlines.solveMinutes"); }} />
                </div>
                <SwitchRow
                    id="category-working-hours" label="Count only working hours" checked={draft.workingHours} onChange={(workingHours) => { change({ workingHours }); clear("config.deadlines"); }}
                    help={draft.workingHours ? <>One day is {timeText(day, 24 * 60)}, a working day in <Link href="/dashboard/settings/service/internal-tickets?section=hours" className="underline underline-offset-2">Working hours</Link>.</> : "Counts day and night: one day is 24 hours."}
                />
                {hasDeadline ? (
                    <>
                        <DurationField id="category-warn" label="Warn before a deadline" value={draft.warn} help="The person working on it is told, or the whole team while nobody has it." error={errors["config.deadlines.warnMinutes"]} onChange={(warn) => { change({ warn }); clear("config.deadlines.warnMinutes"); }} />
                        <div className="grid gap-3 sm:grid-cols-2">
                            <FormField id="category-high" label="High priority gets (% of the time)" error={errors["config.deadlines.highPercent"]} help={example("HIGH", draft.highPercent)}>
                                <Input type="number" min={5} max={100} inputMode="numeric" value={draft.highPercent} onChange={(event) => { change({ highPercent: event.target.value }); clear("config.deadlines.highPercent"); }} className="w-20" />
                            </FormField>
                            <FormField id="category-urgent" label="Urgent gets (% of the time)" error={errors["config.deadlines.urgentPercent"]} help={example("URGENT", draft.urgentPercent)}>
                                <Input type="number" min={5} max={100} inputMode="numeric" value={draft.urgentPercent} onChange={(event) => { change({ urgentPercent: event.target.value }); clear("config.deadlines.urgentPercent"); }} className="w-20" />
                            </FormField>
                        </div>
                    </>
                ) : null}
            </Section>
            <Section layout="split" id="category-closing" title="Closing" description="Once a ticket is marked as resolved.">
                <div className="grid gap-3 sm:grid-cols-2">
                    <FormField id="category-close" label="Closes by itself after (days)" error={errors["config.closeAfterDays"]}>
                        <Input type="number" min={1} max={60} inputMode="numeric" value={draft.closeAfterDays} onChange={(event) => { change({ closeAfterDays: event.target.value }); clear("config.closeAfterDays"); }} className="w-20" />
                    </FormField>
                    <FormField id="category-reopen" label="Can be reopened for (days)" help="After it has closed. 0 means it can't be reopened." error={errors["config.reopenDays"]}>
                        <Input type="number" min={0} max={180} inputMode="numeric" value={draft.reopenDays} onChange={(event) => { change({ reopenDays: event.target.value }); clear("config.reopenDays"); }} className="w-20" />
                    </FormField>
                </div>
            </Section>
        </>
    );
}

export function ChatPanel({ draft, change, clear, errors, settings, lost }: PanelProps) {
    return (
        <>
            <Section layout="split" id="category-notes" title="Team notes" description="Notes inside the chat for the people who work on the ticket.">
                <SwitchRow id="category-team-notes" label="The team can write notes to each other" help="The person who raised the ticket doesn't see them, unless they work on it themselves." checked={draft.teamNotes} onChange={(teamNotes) => change({ teamNotes })} />
            </Section>
            <Section layout="split" id="category-lead-card" title="Lead details" description="Whoever handles or approves a ticket but can't open its lead sees only these, if the person who raised it could open that lead.">
                <div className="space-y-1">
                    <p className="text-sm font-medium">Details they see</p>
                    <ChoiceList label="Details they see" placeholder="None" options={settings.leadFields.map((field) => ({ id: field.key, label: field.label }))} value={draft.leadCardFields} onChange={(leadCardFields) => { change({ leadCardFields }); clear("config.leadCardFields"); }} invalid={!!errors["config.leadCardFields"]} />
                    <ErrorLine>{errors["config.leadCardFields"]}</ErrorLine>
                    <p className="text-xs text-muted-foreground">A detail their role hides stays hidden.</p>
                </div>
                {lost.card ? <Notice>A lead detail chosen here was deleted, so it is left out.</Notice> : null}
            </Section>
        </>
    );
}
