"use client";

import { useState } from "react";
import Link from "next/link";
import { Segmented } from "@/components/ui/segmented";
import { typeSettings } from "@/lib/capture/settings";
import { FieldRulesTable } from "./field-rules-table";
import type { PartProps } from "./source-setup";

/** Anybody can fill in an ad's form, and a phone number or email is also how a student gets into a portal. */
const OPEN_FORM = { keys: ["phone", "email"], why: "Never updated: anybody can fill in the form" };

/** Where this source differs from the workspace's rules for a record that is there already. */
export function SourceRules({ source, options, draft, onChange, disabled }: PartProps) {
    const { settings } = draft, type = settings.makes === "BOTH" ? options.types.find((item) => item.id === settings.typeId) : undefined, [part, setPart] = useState<"lead" | "opportunity">("lead");
    const shown = type ? part : "lead", set = (own: typeof settings.own) => onChange({ ...draft, settings: { ...settings, own } });
    return (
        <div className="space-y-3">
            <p className="max-w-3xl text-sm text-muted-foreground">When somebody comes in again, each field follows the workspace&apos;s <Link href="/dashboard/settings/integrations/capture-rules" className="text-primary hover:underline">Capture rules</Link>, unless you set it differently for this source.</p>
            {type ? <Segmented label="Rules for" value={shown} onChange={setPart} options={[{ value: "lead", label: "Lead" }, { value: "opportunity", label: `Opportunity: ${type.name}` }]} /> : null}
            {shown === "lead" ? <FieldRulesTable fields={options.leadFields} rules={settings.own.lead} workspace={options.workspaceRules.lead.rules} fixed={source.kind === "AGENCY" ? undefined : OPEN_FORM} disabled={disabled} onChange={(lead) => set({ ...settings.own, lead })} />
                : <FieldRulesTable fields={type!.fields} rules={settings.own.opportunity} workspace={typeSettings(options.workspaceRules, type!.id).rules} disabled={disabled} onChange={(opportunity) => set({ ...settings.own, opportunity })} />}
        </div>
    );
}
