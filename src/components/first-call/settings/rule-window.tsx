"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { ConditionBuilder, type ConditionFieldOption, type CrmCondition } from "@/components/common/condition-builder";
import { FormField } from "@/components/common/form-field";
import { NumberBox } from "@/components/booking/page-settings";
import { FormWindow, refuse, SwitchRow } from "@/components/portals/payments/shared";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Segmented } from "@/components/ui/segmented";
import { SelectItem } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { SelectField } from "@/components/voice-bots/builder/select-field";
import { useLeadStatusOptions } from "@/hooks/use-lead-status-options";
import { apiFetch } from "@/lib/api";
import { FIRST_CALL_STARTS, FIRST_RULE, HOW, HOW_LABELS, ORDER_LABELS, ORDERS, ruleInput, START_LABELS, START_NOTES, type RuleInput, type RuleSettings } from "@/lib/first-call/rules";
import type { FirstCallOptions, RuleShown } from "@/lib/first-call/settings-view";
import { MessageFields, PeopleList, Tries, Wrong } from "./rule-parts";

export const SETUP_API = "/settings/first-call";
const TABS = [{ value: "when", label: "When" }, { value: "who", label: "Who calls" }, { value: "tries", label: "Tries and hours" }, { value: "messages", label: "Messages" }] as const;
type Tab = (typeof TABS)[number]["value"];
const tabOf = (path: string): Tab => (/^settings\.(tries|hours)/.test(path) ? "tries" : /^settings\.(missed|afterHours|bot\.message)/.test(path) ? "messages" : path.startsWith("settings.") && !path.startsWith("settings.unknownCallers") ? "who" : "when");
const DAYS = [[1, "Mon"], [2, "Tue"], [3, "Wed"], [4, "Thu"], [5, "Fri"], [6, "Sat"], [0, "Sun"]] as const;

const emptyRule = (): RuleInput => ({ name: "", isActive: false, module: "LEAD", opportunityTypeId: null, starts: ["NEW", "REPEAT", "MISSED_CALL"], conditions: [], settings: structuredClone(FIRST_RULE) });
const draftOf = (rule: RuleShown | null): RuleInput => (rule ? { name: rule.name, isActive: rule.isActive, module: rule.module, opportunityTypeId: rule.opportunityTypeId, starts: rule.starts, conditions: rule.conditions, settings: rule.settings } : emptyRule());

/** What a condition can look at: the usual fields and the workspace's own. */
function useFields(module: RuleInput["module"], conditions: CrmCondition[], sources: string[]): ConditionFieldOption[] {
    const statuses = useLeadStatusOptions(conditions), [own, setOwn] = useState<ConditionFieldOption[]>([]);
    useEffect(() => {
        let left = false;
        apiFetch<Array<{ key: string; label: string; fieldType: string; options?: string[] }>>(`/custom-fields?objectType=${module}`)
            .then((fields) => { if (!left) setOwn(fields.map((field) => ({ key: field.key, label: field.label, type: field.fieldType === "NUMBER" ? "number" : field.fieldType === "DATE" ? "date" : field.fieldType === "CHECKBOX" ? "boolean" : field.options?.length ? "select" : "text", options: field.options }))); }).catch(() => { if (!left) setOwn([]); });
        return () => { left = true; };
    }, [module]);
    return useMemo(() => {
        if (module === "OPPORTUNITY") return [{ key: "amount", label: "Amount", type: "number" as const }, { key: "priority", label: "Priority", type: "select" as const, options: ["LOW", "MEDIUM", "HIGH"].map((value) => ({ value, label: value[0] + value.slice(1).toLowerCase() })) }, ...own];
        // A source a saved condition names stays to be chosen, also when no lead has it any more.
        const named = conditions.filter((one) => one.field === "source").flatMap((one) => (Array.isArray(one.value) ? one.value : typeof one.value === "string" && one.value ? [one.value] : [])), all = [...new Set([...sources, ...named])];
        return [all.length ? { key: "source", label: "Source", type: "select" as const, options: all } : { key: "source", label: "Source", type: "text" as const }, { key: "status", label: "Status", type: "select" as const, options: statuses }, { key: "email", label: "Email", type: "text" as const }, { key: "company", label: "Company", type: "text" as const }, ...own];
    }, [module, own, sources, statuses, conditions]);
}

export function RuleWindow({ rule, options, onClose, onSaved }: { rule: RuleShown | null; options: FirstCallOptions; onClose: () => void; onSaved: () => unknown }) {
    const [opened] = useState(() => draftOf(rule)), [draft, setDraft] = useState(opened), [tab, setTab] = useState<Tab>("when");
    const save = async () => {
        const conditions = draft.conditions.filter((one) => one.field), result = ruleInput.safeParse({ ...draft, conditions });
        if (!result.success) refuse(result.error.issues.length === 1 ? result.error.issues[0].message : "Check the marked boxes.", Object.fromEntries(result.error.issues.map((issue) => [issue.path.join("."), issue.message])));
        await apiFetch(rule ? `${SETUP_API}/rules/${encodeURIComponent(rule.id)}` : `${SETUP_API}/rules`, { method: rule ? "PUT" : "POST", body: JSON.stringify(rule ? { ...result.data, version: rule.version } : result.data) });
        toast.success(rule ? "Rule saved" : result.data.isActive ? "Rule added" : "Rule added. It is still off");
        await onSaved();
    };
    return (
        <FormWindow title={rule ? "Edit rule" : "Add rule"} saveLabel={rule ? "Save changes" : "Add rule"} maxWidth="md" dirty={JSON.stringify(draft) !== JSON.stringify(opened)} onClose={onClose} save={save}>
            {(errors) => <Editor draft={draft} onChange={setDraft} options={options} errors={errors} tab={tab} setTab={setTab} />}
        </FormWindow>
    );
}

function Editor({ draft, onChange, options, errors, tab, setTab }: { draft: RuleInput; onChange: (draft: RuleInput) => void; options: FirstCallOptions; errors: Record<string, string>; tab: Tab; setTab: (tab: Tab) => void }) {
    const { settings } = draft, set = (change: Partial<RuleSettings>) => onChange({ ...draft, settings: { ...settings, ...change } }), wrong = (key: string) => errors[`settings.${key}`], fields = useFields(draft.module, draft.conditions as CrmCondition[], options.sources);
    // A refusal opens the tab it is about.
    const marked = new Set(Object.keys(errors).map(tabOf));
    useEffect(() => { const first = TABS.find((one) => Object.keys(errors).some((path) => tabOf(path) === one.value)); if (first) setTab(first.value); }, [errors, setTab]);
    const number = (value: number | null) => value as number, kind = draft.module, people = settings.people, setPeople = (change: Partial<RuleSettings["people"]>) => set({ people: { ...people, ...change } }), setHours = (change: Partial<RuleSettings["hours"]>) => set({ hours: { ...settings.hours, ...change } });
    const gone = (list: Array<{ id: string }>, id: string | null) => (id && !list.some((one) => one.id === id) ? <SelectItem value={id}>Not there any more</SelectItem> : null);
    const cantDial = options.phone !== "DIALS";
    return (
        <Tabs value={tab} onValueChange={(next) => setTab(next as Tab)} className="gap-3">
            <TabsList>{TABS.map((one) => <TabsTrigger key={one.value} value={one.value}>{one.label}{marked.has(one.value) ? <span className="size-1.5 rounded-full bg-destructive"><span className="sr-only">(something to put right)</span></span> : null}</TabsTrigger>)}</TabsList>
            <TabsContent value="when" className="min-h-80 space-y-4">
                <div className="flex flex-wrap items-start gap-x-6 gap-y-3">
                    <FormField id="rule-name" label="Name" required error={errors.name} className="min-w-52 flex-1"><Input maxLength={120} value={draft.name} onChange={(event) => onChange({ ...draft, name: event.target.value })} /></FormField>
                    <div className="space-y-1"><p className="text-sm font-medium">For</p><Segmented label="For" value={kind} onChange={(next) => onChange({ ...draft, module: next, opportunityTypeId: null, conditions: [], starts: next === "OPPORTUNITY" ? draft.starts.filter((one) => one !== "MISSED_CALL") : draft.starts })} options={[{ value: "LEAD", label: "Leads" }, { value: "OPPORTUNITY", label: "Opportunities" }]} /></div>
                    {kind === "OPPORTUNITY" ? <SelectField id="rule-type" label="Opportunity type" required className="w-52" value={draft.opportunityTypeId ?? undefined} placeholder="Choose" error={errors.opportunityTypeId} onValueChange={(opportunityTypeId) => onChange({ ...draft, opportunityTypeId })}>{options.opportunityTypes.map((one) => <SelectItem key={one.id} value={one.id}>{one.name}</SelectItem>)}{gone(options.opportunityTypes, draft.opportunityTypeId)}</SelectField> : null}
                    <div className="pt-6 max-sm:pt-0"><SwitchRow id="rule-on" label="Switched on" checked={draft.isActive} onChange={(isActive) => onChange({ ...draft, isActive })} /></div>
                </div>
                <fieldset className="space-y-1">
                    <legend className="mb-1 text-sm font-medium">What starts it</legend>
                    <div className="grid gap-x-6 gap-y-1.5 md:grid-cols-2">
                        {FIRST_CALL_STARTS.map((start) => {
                            const shut = kind === "OPPORTUNITY" && start === "MISSED_CALL";
                            return <div key={start} className="flex items-start gap-2"><Checkbox id={`rule-start-${start}`} className="mt-0.5" disabled={shut} checked={draft.starts.includes(start)} aria-describedby={`rule-start-${start}-help`} onCheckedChange={(on) => onChange({ ...draft, starts: on === true ? [...draft.starts, start] : draft.starts.filter((one) => one !== start) })} /><div><Label htmlFor={`rule-start-${start}`} className="font-normal">{START_LABELS[start]}</Label><p id={`rule-start-${start}-help`} className="text-xs text-muted-foreground">{shut ? "Only in a rule for leads." : START_NOTES[start]}</p></div></div>;
                        })}
                    </div>
                    <Wrong>{errors.starts}</Wrong>
                </fieldset>
                {kind === "LEAD" && draft.starts.includes("MISSED_CALL") ? <SwitchRow id="rule-unknown" label="Make a lead of a caller you don't know" help="Off: only students who are in the CRM are called back." checked={settings.unknownCallers} onChange={(unknownCallers) => set({ unknownCallers })} /> : null}
                <ConditionBuilder title="Only when all of these fit" fields={fields} conditions={draft.conditions as CrmCondition[]} onChange={(conditions) => onChange({ ...draft, conditions: conditions as RuleInput["conditions"] })} />
                <Wrong>{Object.keys(errors).some((path) => path.startsWith("conditions")) ? "Check the conditions." : undefined}</Wrong>
            </TabsContent>
            <TabsContent value="who" className="min-h-80 space-y-4">
                <div className="flex flex-wrap items-start gap-x-6 gap-y-3">
                    <SelectField id="rule-how" label="How" className="w-80 max-w-full" value={settings.how} onValueChange={(how) => set({ how: how as RuleSettings["how"], ...(how === "RING" && settings.order === "ALL" ? { order: "TURNS_THEN_ALL" as const } : {}) })}
                        help={settings.how !== "ACCEPT" && cantDial ? "The phone system doesn't start calls, so this can't work yet." : settings.how === "RING" ? "Their phone rings. When they pick up, the student is called." : settings.how === "ACCEPT" ? "They get a window with a countdown, and an alert on their phone." : undefined}>
                        {HOW.map((how) => <SelectItem key={how} value={how} disabled={how === "BOT" && !options.bots.length && settings.how !== "BOT"}>{HOW_LABELS[how]}</SelectItem>)}
                    </SelectField>
                    {settings.how === "BOT" ? <>
                        <SelectField id="rule-bot" label="Voice bot" required className="w-52" value={settings.bot.id ?? undefined} placeholder="Choose" error={wrong("bot.id")} onValueChange={(id) => set({ bot: { ...settings.bot, id } })}>{options.bots.map((one) => <SelectItem key={one.id} value={one.id}>{one.name}</SelectItem>)}{gone(options.bots, settings.bot.id)}</SelectField>
                        <SelectField id="rule-bot-then" label="When they are interested" className="w-72 max-w-full" value={settings.bot.then} onValueChange={(then) => set({ bot: { ...settings.bot, then: then as "CONNECT" | "AFTER" } })}><SelectItem value="CONNECT">Connect them to a free person</SelectItem><SelectItem value="AFTER">A person calls them afterwards</SelectItem></SelectField>
                    </> : null}
                </div>
                <div className="flex flex-wrap items-start gap-x-6 gap-y-3">
                    <SelectField id="rule-from" label={settings.how === "BOT" ? "People who take over" : "Who is asked"} className="w-72 max-w-full" value={people.from} onValueChange={(from) => setPeople({ from: from as RuleSettings["people"]["from"] })}><SelectItem value="OWNER_TEAM">The owner and their team</SelectItem><SelectItem value="TEAM">A team</SelectItem><SelectItem value="PEOPLE">People you choose</SelectItem></SelectField>
                    {people.from === "TEAM" ? <SelectField id="rule-team" label="Team" required className="w-52" value={people.teamId ?? undefined} placeholder="Choose" error={wrong("people.teamId")} onValueChange={(teamId) => setPeople({ teamId })}>{options.teams.map((one) => <SelectItem key={one.id} value={one.id}>{one.name}</SelectItem>)}{gone(options.teams, people.teamId)}</SelectField> : null}
                    <div className="pt-6 max-sm:pt-0"><SwitchRow id="rule-owner-first" label="The owner first" checked={people.ownerFirst} onChange={(ownerFirst) => setPeople({ ownerFirst })} /></div>
                </div>
                {people.from === "PEOPLE" ? <PeopleList people={options.people} chosen={people.userIds} error={wrong("people.userIds")} onChange={(userIds) => setPeople({ userIds })} /> : null}
                <div className="flex flex-wrap items-start gap-x-6 gap-y-3">
                    <SelectField id="rule-order" label="In which order" className="w-56" value={settings.order} error={wrong("order")} onValueChange={(order) => set({ order: order as RuleSettings["order"] })}>{ORDERS.map((order) => <SelectItem key={order} value={order} disabled={order === "ALL" && settings.how === "RING"}>{ORDER_LABELS[order]}</SelectItem>)}</SelectField>
                    {settings.order === "TURNS_THEN_ALL" ? <NumberBox id="rule-turns" label="One by one" unit="people" value={settings.turns} error={wrong("turns")} onChange={(turns) => set({ turns: number(turns) })} /> : null}
                    {settings.order === "ALL" ? null : <NumberBox id="rule-seconds" label="Each has" unit="seconds" value={settings.seconds} error={wrong("seconds")} onChange={(seconds) => set({ seconds: number(seconds) })} />}
                </div>
                <div className="flex flex-wrap items-start gap-x-6 gap-y-3">
                    <SelectField id="rule-owner" label={kind === "LEAD" ? "The lead then belongs to" : "The opportunity then belongs to"} className="w-56" value={settings.owner} onValueChange={(owner) => set({ owner: owner as RuleSettings["owner"] })}><SelectItem value="CALLER">Whoever takes the call</SelectItem><SelectItem value="KEEP">The owner it has</SelectItem></SelectField>
                    <NumberBox id="rule-manager" label="Tell the manager after" unit="minutes without a call" value={settings.managerAfter} error={wrong("managerAfter")} help="0: never." onChange={(managerAfter) => set({ managerAfter: number(managerAfter) })} />
                </div>
            </TabsContent>
            <TabsContent value="tries" className="min-h-80 space-y-4">
                <div className="space-y-2"><div><p className="text-sm font-medium">When nobody answers</p><p className="text-xs text-muted-foreground">Each try counts from the call before it, and stays inside the hours below. It stops as soon as they answer or write back.</p></div><Tries tries={settings.tries} errors={errors} onChange={(tries) => set({ tries })} /></div>
                <div className="space-y-2 border-t pt-3">
                    <p className="text-sm font-medium">Calls are made</p>
                    <div className="flex flex-wrap items-start gap-x-6 gap-y-3">
                        <fieldset><legend className="sr-only">Days</legend><div className="flex min-h-8 flex-wrap items-center gap-x-3 gap-y-1.5">{DAYS.map(([day, label]) => <div key={day} className="flex items-center gap-1.5"><Checkbox id={`rule-day-${day}`} checked={settings.hours.days.includes(day)} onCheckedChange={(on) => setHours({ days: on === true ? [...settings.hours.days, day].sort() : settings.hours.days.filter((one) => one !== day) })} /><Label htmlFor={`rule-day-${day}`} className="font-normal">{label}</Label></div>)}</div><Wrong>{wrong("hours.days")}</Wrong></fieldset>
                        <div className="flex items-center gap-2"><Input type="time" aria-label="From" className="w-28" value={settings.hours.start} aria-invalid={wrong("hours") || wrong("hours.start") ? true : undefined} onChange={(event) => setHours({ start: event.target.value })} /><span className="text-sm text-muted-foreground">to</span><Input type="time" aria-label="Until" className="w-28" value={settings.hours.end} aria-invalid={wrong("hours") || wrong("hours.end") ? true : undefined} onChange={(event) => setHours({ end: event.target.value })} /></div>
                    </div>
                    <Wrong>{wrong("hours") ?? wrong("hours.start") ?? wrong("hours.end")}</Wrong>
                    <SwitchRow id="rule-holidays" label="Not on holidays" checked={settings.hours.skipHolidays} onChange={(skipHolidays) => setHours({ skipHolidays })} help={options.holidays ? undefined : "The list of holidays has no coming day yet."} />
                    <p className="text-xs text-muted-foreground">Holidays are kept with the <Link href="/dashboard/voice-bots?tab=holidays" className="text-primary hover:underline">voice bots</Link>. Quiet hours of the phone system hold as well.</p>
                </div>
            </TabsContent>
            <TabsContent value="messages" className="min-h-80 space-y-4">
                <MessagePart title="After the first call nobody answered" note="Sent once."><MessageFields path="settings.missed" value={settings.missed} options={options} errors={errors} onChange={(missed) => set({ missed })} /></MessagePart>
                <MessagePart title="When they come in after hours" note="They are called when the next working time begins."><MessageFields path="settings.afterHours" value={settings.afterHours} options={options} errors={errors} onChange={(afterHours) => set({ afterHours })} /></MessagePart>
                {settings.how === "BOT" ? <MessagePart title="After the voice bot's call" note="Sent when the bot spoke to them and a person calls next."><MessageFields path="settings.bot.message" value={settings.bot.message} options={options} errors={errors} onChange={(message) => set({ bot: { ...settings.bot, message } })} /></MessagePart> : null}
                <p className="text-xs text-muted-foreground">“Do not SMS”, “Do not WhatsApp” and your monthly limits hold.</p>
            </TabsContent>
        </Tabs>
    );
}
const MessagePart = ({ title, note, children }: { title: string; note: string; children: ReactNode }) => <div className="space-y-2 border-b pb-3 last-of-type:border-b-0"><p className="text-sm font-medium">{title} <span className="font-normal text-muted-foreground">{note}</span></p>{children}</div>;
