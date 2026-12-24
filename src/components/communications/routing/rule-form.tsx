"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { ConditionBuilder, type ConditionFieldOption, type CrmCondition } from "@/components/common/condition-builder";
import { CategoryCheckboxes } from "@/components/communications/senders/category-checkboxes";
import { ROUTING_FIELDS } from "@/lib/communication-senders/routing";
import type { SenderCategory } from "@/lib/communication-senders/constants";
import type { RoutingAdminView, RoutingRuleInput, RoutingRuleView } from "./types";
import { OptionSelect } from "@/components/communications/shared/option-select";
import { emailSettingsHref } from "@/components/communications/email-settings-links";
import { useEditorDismissGuard } from "@/hooks/use-editor-dismiss-guard";

// Communications P3 WP-3J: add or change one routing rule, in a window (Email › Routing). Conditions use the CRM's own ConditionBuilder
// with the routing field list (routing.ts ROUTING_FIELDS); lists of people, teams, roles, campaigns and
// workflows come from the workspace.
// UI audit 2026-12-16: MR-03 "Email senders" is a link; MR-06 the shared Select.
export function routingConditionFields(data: RoutingAdminView): ConditionFieldOption[] {
    const lists = {
        users: data.options.users, teams: data.options.teams, roles: data.options.roles, campaigns: data.options.campaigns, automations: data.options.automations,
    };
    return ROUTING_FIELDS.map((field) => ({
        key: field.key,
        label: `${field.group}: ${field.label}`,
        type: field.type,
        ...(field.options ? { options: field.options.map((o) => ({ value: o.value, label: o.label })) } : {}),
        ...(field.optionsFrom ? { options: lists[field.optionsFrom].map((o) => ({ value: o.id, label: o.name })) } : {}),
    }));
}

export function RoutingRuleForm({ data, rule, saving, error, onSubmit, onCancel, onTest }: {
    data: RoutingAdminView;
    rule?: RoutingRuleView;
    saving: boolean;
    error: string | null;
    onSubmit: (input: RoutingRuleInput) => void;
    onCancel?: () => void;
    onTest?: (input: RoutingRuleInput) => void;
}) {
    const idPrefix = rule ? `rule-${rule.id}` : "rule-new";
    const [name, setName] = useState(rule?.name ?? "");
    const [description, setDescription] = useState(rule?.description ?? "");
    const [categories, setCategories] = useState<SenderCategory[]>(rule?.categories ?? ["BUSINESS_COMMUNICATION"]);
    const [conditions, setConditions] = useState<CrmCondition[]>((rule?.conditions.conditions ?? []) as CrmCondition[]);
    const [logic, setLogic] = useState<"AND" | "OR">(rule?.conditions.conditionLogic ?? "AND");
    const [senderId, setSenderId] = useState(rule?.sender.id ?? "");
    const [active, setActive] = useState(rule ? rule.status === "ACTIVE" : true);
    const fields = useMemo(() => routingConditionFields(data), [data]);
    // Only senders allowed for every kind of message the rule covers.
    const senders = data.senders.filter((s) => s.status === "ACTIVE" && categories.every((c) => s.categories.includes(c)));
    const input = (): RoutingRuleInput => ({
        name: name.trim(), description: description.trim(), categories, conditions: conditions as RoutingRuleInput["conditions"], conditionLogic: logic, senderId, status: active ? "ACTIVE" : "DISABLED",
    });
    const ready = !!name.trim() && categories.length > 0 && !!senderId;
    // The form sits in a window: with something changed, Escape, a click outside and the close button
    // ask before closing, and nothing closes the window while the rule saves.
    const fieldsNow = JSON.stringify([name, description, categories, conditions, logic, senderId, active]);
    const [openedWith] = useState(fieldsNow);
    useEditorDismissGuard(fieldsNow !== openedWith, saving);

    return (
        <form className="min-w-0 space-y-4" onSubmit={(e) => { e.preventDefault(); if (ready) onSubmit(input()); }} aria-label={rule ? `Edit ${rule.name}` : "Add a routing rule"}>
            <div className="grid min-w-0 gap-3 sm:grid-cols-2">
                <div className="min-w-0 space-y-1.5">
                    <Label htmlFor={`${idPrefix}-name`}>Rule name</Label>
                    <Input id={`${idPrefix}-name`} value={name} maxLength={100} onChange={(e) => setName(e.target.value)} placeholder="Admissions team leads" />
                </div>
                <div className="min-w-0 space-y-1.5">
                    <Label htmlFor={`${idPrefix}-description`}>Note (optional)</Label>
                    <Input id={`${idPrefix}-description`} value={description} maxLength={500} onChange={(e) => setDescription(e.target.value)} />
                </div>
            </div>
            <CategoryCheckboxes idPrefix={`${idPrefix}-cat`} value={categories} onChange={setCategories} />
            <ConditionBuilder
                title="When"
                description="All messages of the chosen kinds match when there are no conditions. Record fields come from the lead or opportunity the email is about."
                fields={fields}
                conditions={conditions}
                logic={logic}
                onLogicChange={setLogic}
                onChange={(next) => setConditions(next.slice(0, data.limits.conditions))}
            />
            <div className="grid min-w-0 gap-1.5 sm:grid-cols-[12rem_1fr] sm:items-center">
                <Label htmlFor={`${idPrefix}-sender`}>Send from</Label>
                <OptionSelect id={`${idPrefix}-sender`} value={senderId} onValueChange={setSenderId} placeholder="Choose a shared sender"
                    options={[
                        ...senders.map((s) => ({ value: s.id, label: `${s.name} <${s.address}>${s.blockedReason ? " (can't send now)" : ""}` })),
                        ...(rule && !senders.some((s) => s.id === rule.sender.id) ? [{ value: rule.sender.id, label: rule.sender.address ?? "Unavailable sender", disabled: true }] : []),
                    ]} />
            </div>
            <p className="text-xs text-muted-foreground">
                Whoever sends must be allowed to use this sender (<Link className="underline underline-offset-2" href={emailSettingsHref("senders")}>Senders</Link>). If they aren&apos;t, or its domain can&apos;t send right now, the email is blocked and they choose a sender; it never falls back to another rule or the default.
            </p>
            <div className="flex items-center gap-3">
                <Switch id={`${idPrefix}-active`} checked={active} onCheckedChange={(checked) => setActive(!!checked)} />
                <Label htmlFor={`${idPrefix}-active`}>Rule is on</Label>
            </div>
            {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
            <div className="flex flex-row-reverse flex-wrap gap-2">
                <Button type="submit" disabled={saving || !ready}>{rule ? "Save rule" : "Add rule"}</Button>
                {onTest ? <Button type="button" variant="outline" disabled={saving || !ready} onClick={() => onTest(input())}>Test before saving</Button> : null}
                {onCancel ? <Button type="button" variant="outline" onClick={onCancel}>Cancel</Button> : null}
            </div>
        </form>
    );
}
