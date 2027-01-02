"use client";

import { useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { ArrowDown, ArrowUp, Pencil, Trash2 } from "lucide-react";
import { useConfirm } from "@/components/common/dialogs-provider";
import { EmptyState } from "@/components/common/empty-state";
import { lazyWindow } from "@/components/common/lazy-window";
import { ModuleGate } from "@/components/common/module-gate";
import { TableSkeleton } from "@/components/common/skeletons";
import { PageHeader } from "@/components/layout/page-header";
import { LoadFailed, useAnswer, useDoing } from "@/components/portals/payments/shared";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { apiFetch } from "@/lib/api";
import { ORDER_LABELS, START_LABELS } from "@/lib/first-call/rules";
import type { FirstCallOptions, FirstCallSetup, RuleShown } from "@/lib/first-call/settings-view";

const SETUP_API = "/settings/first-call";
const RuleWindow = lazyWindow(() => import("@/components/first-call/settings/rule-window").then((loaded) => loaded.RuleWindow));
const EverybodyWindow = lazyWindow(() => import("@/components/first-call/settings/windows").then((loaded) => loaded.EverybodyWindow));
const TryWindow = lazyWindow(() => import("@/components/first-call/settings/windows").then((loaded) => loaded.TryWindow));

const nameIn = (list: Array<{ id: string; name: string }>, id: string | null) => list.find((one) => one.id === id)?.name;
function whoOf({ settings }: RuleShown, options: FirstCallOptions): string {
    const { people, how, order } = settings, who = people.from === "TEAM" ? nameIn(options.teams, people.teamId) ?? "A team that is gone" : people.from === "PEOPLE" ? `${people.userIds.length} ${people.userIds.length === 1 ? "person" : "people"}` : "The owner and their team";
    return how === "BOT" ? `${nameIn(options.bots, settings.bot.id) ?? "A voice bot that is gone"}, then ${who[0].toLowerCase() === who[0] || people.from === "TEAM" ? who : who[0].toLowerCase() + who.slice(1)}` : how === "RING" ? `${who}: the phone rings` : `${who}: ${ORDER_LABELS[order].toLowerCase()}`;
}
const PHONE: Record<Exclude<FirstCallOptions["phone"], "DIALS">, string> = { BY_HAND: "No phone system starts calls for you yet, so whoever accepts dials the student themselves.", OFF: "The phone system is switched off, so no call can start." };

/** Settings › Calling › First calls: who calls a new lead, and what follows. */
export default function FirstCallPage() { return <ModuleGate moduleKey="TELEPHONY" name="Telephony"><Rules /></ModuleGate>; }
function Rules() {
    const answer = useAnswer<FirstCallSetup>(SETUP_API), { data } = answer, { doing, run } = useDoing(), confirm = useConfirm(), [open, setOpen] = useState<{ rule: RuleShown | null } | "EVERYBODY" | "TRY" | null>(null);
    const path = (rule: RuleShown) => `${SETUP_API}/rules/${encodeURIComponent(rule.id)}`, close = () => setOpen(null);
    const move = (at: number, by: number) => {
        const ids = data!.rules.map((rule) => rule.id);
        [ids[at], ids[at + by]] = [ids[at + by], ids[at]];
        void run("order", () => apiFetch(`${SETUP_API}/order`, { method: "PUT", body: JSON.stringify({ ids }) }), null, answer.load);
    };
    const remove = async (rule: RuleShown) => {
        if (!(await confirm({ title: `Delete ${rule.name}?`, description: rule.open ? `${rule.open} ${rule.open === 1 ? "student it is calling now is" : "students it is calling now are"} still called.` : "First calls it made stay in the reports.", confirmLabel: "Delete rule", destructive: true }))) return;
        void run(rule.id, () => apiFetch(path(rule), { method: "DELETE" }), "Rule deleted", answer.load);
    };
    return (
        <div className="min-w-0">
            <PageHeader title="First calls" description="Who calls a new lead, how fast, and what happens when nobody answers."
                primaryAction={data ? <div className="flex flex-wrap gap-2">{data.rules.length ? <Button variant="outline" onClick={() => setOpen("TRY")}>Try with a lead</Button> : null}<Button variant="outline" onClick={() => setOpen("EVERYBODY")}>Settings for all rules</Button><Button onClick={() => setOpen({ rule: null })}>Add rule</Button></div> : null} />
            {data && data.options.phone !== "DIALS" ? <p className="mb-3 text-sm text-muted-foreground">{PHONE[data.options.phone]} <HoverLink href="/dashboard/settings/integrations?section=phone-system" className="text-primary hover:underline">Phone system</HoverLink></p> : null}
            {answer.error ? <LoadFailed answer={answer} /> : !data ? <TableSkeleton rows={4} columns={5} hasToolbar={false} /> : !data.rules.length ? (
                <EmptyState title="No rule yet" description="A rule offers every new lead to somebody who is free, within seconds." action={<Button onClick={() => setOpen({ rule: null })}>Add rule</Button>} />
            ) : (
                <>
                    <Card className="gap-0 overflow-hidden py-0">
                        <Table data-phone-cards>
                            <TableHeader><TableRow><TableHead className="w-10">No.</TableHead><TableHead>Rule</TableHead><TableHead>Starts when</TableHead><TableHead>Who calls</TableHead><TableHead className="w-16">On</TableHead><TableHead><span className="sr-only">Actions</span></TableHead></TableRow></TableHeader>
                            <TableBody autoPage={false}>{data.rules.map((rule, at) => (
                                <TableRow key={rule.id}>
                                    <TableCell data-label="No." className="tabular-nums text-muted-foreground">{at + 1}</TableCell>
                                    <TableCell data-label="Rule"><div className="min-w-0 max-md:text-right"><button type="button" className="text-left font-medium hover:underline focus-visible:underline" onClick={() => setOpen({ rule })}>{rule.name}</button>
                                        <p className="text-xs text-muted-foreground">{rule.module === "OPPORTUNITY" ? `Opportunities: ${nameIn(data.options.opportunityTypes, rule.opportunityTypeId) ?? "a type that is gone"}` : "Leads"}{rule.conditions.length ? `, ${rule.conditions.length} ${rule.conditions.length === 1 ? "condition" : "conditions"}` : ""}</p>
                                        {rule.problems.map((problem) => <p key={problem} className="text-xs text-status-warning-foreground">{problem}</p>)}</div></TableCell>
                                    <TableCell data-label="Starts when" className="text-sm">{rule.starts.map((start) => START_LABELS[start]).join(", ")}</TableCell>
                                    <TableCell data-label="Who calls">{whoOf(rule, data.options)}</TableCell>
                                    <TableCell data-label="On"><Switch size="sm" checked={rule.isActive} disabled={!!doing} aria-label={`${rule.name}: on`} onCheckedChange={(isActive) => void run(rule.id, () => apiFetch(path(rule), { method: "PATCH", body: JSON.stringify({ isActive }) }), isActive ? "Rule switched on" : "Rule switched off", answer.load)} /></TableCell>
                                    <TableCell data-label=""><div className="flex justify-end gap-0.5">
                                        {data.rules.length > 1 ? <><Button size="icon-sm" variant="ghost" disabled={!at || !!doing} aria-label={`Move ${rule.name} up`} onClick={() => move(at, -1)}><ArrowUp /></Button><Button size="icon-sm" variant="ghost" disabled={at === data.rules.length - 1 || !!doing} aria-label={`Move ${rule.name} down`} onClick={() => move(at, 1)}><ArrowDown /></Button></> : null}
                                        <Button size="icon-sm" variant="ghost" aria-label={`Edit ${rule.name}`} onClick={() => setOpen({ rule })}><Pencil /></Button><Button size="icon-sm" variant="ghost" disabled={!!doing} aria-label={`Delete ${rule.name}`} onClick={() => void remove(rule)}><Trash2 /></Button>
                                    </div></TableCell>
                                </TableRow>
                            ))}</TableBody>
                        </Table>
                    </Card>
                    <p className="mt-2 text-xs text-muted-foreground">The first rule that fits counts. A student who is waiting keeps the rule as it was when they came in.</p>
                </>
            )}
            {data && open === "EVERYBODY" ? <EverybodyWindow setup={data} onClose={close} onSaved={answer.load} /> : null}
            {open === "TRY" ? <TryWindow onClose={close} /> : null}
            {data && open && typeof open === "object" ? <RuleWindow rule={open.rule} options={data.options} onClose={close} onSaved={answer.load} /> : null}
        </div>
    );
}
