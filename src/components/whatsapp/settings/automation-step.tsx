"use client";

import { useEffect, useState } from "react";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { templateTitle } from "@/components/whatsapp/chat-composer";
import { apiFetch } from "@/lib/api";
import { portalBlanksOf, stepVariables, type StepVariable } from "@/lib/whatsapp/automation-step";
import { templateOnNumber, type BlankSetting } from "@/lib/whatsapp/blanks";
import type { TemplateComponent, TemplateField } from "@/lib/whatsapp/templates";
import { TemplateBlanks } from "./template-blanks";

/** `loginCode`, `notSetUp`, `note`: W15 (a login code's step supplies the code; a heading's file, place or an offer's end is the template's own). */
type StepTemplate = {
    id: string; connectionId: string; name: string; language: string; category?: string; components: TemplateComponent[]; fields: TemplateField[]; variables: Record<string, StepVariable & BlankSetting>; numberIds?: string[] | null;
    loginCode?: boolean; notSetUp?: string[]; note?: string | null;
};
type StepNumber = { id: string; connectionId: string; displayPhone: string; verifiedName: string | null };
const AUTO = "auto";

/** Settings of the automation step "Send WhatsApp Template". `triggerType`: what starts it; a portal's trigger brings its own details. */
export function WhatsAppStepSettings({ config, onChange, triggerType }: { config: Record<string, unknown>; onChange: (config: Record<string, unknown>) => void; triggerType?: string }) {
    const [data, setData] = useState<{ templates: StepTemplate[]; numbers: StepNumber[] } | null>(null);
    const [failed, setFailed] = useState<string | null>(null);
    useEffect(() => {
        let stale = false;
        apiFetch<{ templates: StepTemplate[]; numbers: StepNumber[] }>("/communications/whatsapp/templates?for=automations").then((found) => { if (!stale) setData(found); }, (error: Error) => { if (!stale) setFailed(error.message || "The templates couldn't be loaded."); });
        return () => { stale = true; };
    }, []);
    if (failed) return <p role="alert" className="text-sm text-destructive">{failed}</p>;
    if (!data) return <p className="text-sm text-muted-foreground">Loading templates…</p>;
    const templateId = String(config.templateId ?? ""), numberId = String(config.numberId ?? "");
    const chosen = data.templates.find((item) => item.id === templateId);
    // The numbers this template may be sent from: its account's, or the ones an admin limited it to (W14).
    const numbers = data.numbers.filter((item) => !!chosen && templateOnNumber(chosen, item));
    const repeated = (name: string) => data.templates.filter((item) => item.name === name).length > 1;
    const pick = (id: string) => {
        const next = data.templates.find((item) => item.id === id);
        // The step starts from the template's defaults (W12); a blank the template leaves to the sender has to be chosen here.
        if (next) onChange({ ...config, templateId: id, variables: stepVariables({ variables: next.variables }), numberId: data.numbers.some((item) => item.id === config.numberId && templateOnNumber(next, item)) ? config.numberId : undefined });
    };
    return (
        <div className="space-y-4 rounded-xl border bg-card p-4">
            <div className="space-y-2">
                <Label htmlFor="step-whatsapp-template">Template</Label>
                <Select value={templateId} onValueChange={pick}>
                    <SelectTrigger id="step-whatsapp-template" className="w-full"><SelectValue placeholder={data.templates.length ? "Choose a template" : "No approved templates yet"} /></SelectTrigger>
                    <SelectContent>
                        {data.templates.map((item) => <SelectItem key={item.id} value={item.id}>{templateTitle(item.name)}{repeated(item.name) ? ` (${item.language})` : ""}</SelectItem>)}
                        {templateId && !chosen ? <SelectItem value={templateId}>A template that can&apos;t be sent any more</SelectItem> : null}
                    </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">Goes to the lead&apos;s phone (for an opportunity, its lead&apos;s). Leads marked Do not WhatsApp, or who replied STOP, don&apos;t get it. Meta charges for templates.</p>
            </div>
            {chosen && (numbers.length > 1 || (numberId && !numbers.some((item) => item.id === numberId))) ? (
                <div className="space-y-2">
                    <Label htmlFor="step-whatsapp-number">Send from</Label>
                    <Select value={numberId || AUTO} onValueChange={(value) => onChange({ ...config, numberId: value === AUTO ? undefined : value })}>
                        <SelectTrigger id="step-whatsapp-number" className="w-full"><SelectValue /></SelectTrigger>
                        <SelectContent>
                            <SelectItem value={AUTO}>The number the lead already chats with, or the default</SelectItem>
                            {numbers.map((item) => <SelectItem key={item.id} value={item.id}>{[item.displayPhone, item.verifiedName].filter(Boolean).join(" · ")}</SelectItem>)}
                            {numberId && !numbers.some((item) => item.id === numberId) ? <SelectItem value={numberId}>A number this template can&apos;t use</SelectItem> : null}
                        </SelectContent>
                    </Select>
                </div>
            ) : null}
            {chosen?.notSetUp?.length ? <p role="alert" className="text-sm text-status-warning-foreground">{chosen.notSetUp.join(", ")}: not set on this template yet. Set it in Settings › WhatsApp › Templates; until then this automation can&apos;t go live.</p> : null}
            {chosen?.note ? <p className="text-xs text-muted-foreground">{chosen.note}</p> : null}
            {chosen ? <TemplateBlanks template={chosen} variables={stepVariables(config)} onChange={(variables) => onChange({ ...config, variables })} extra={portalBlanksOf(triggerType)} own={chosen.variables} templateId={chosen.id} /> : null}
            {chosen?.fields.length ? <p className="text-xs text-muted-foreground">An automation always uses what is chosen here; nobody is asked. If a field is empty for the lead and has no text for that case, the message isn&apos;t sent and the next steps carry on.</p> : null}
            {chosen?.loginCode ? <p className="text-xs text-muted-foreground">A login code is sent at any hour, as soon as the automation reaches this step.</p> : (
            <div className="flex items-start justify-between gap-3">
                <div className="space-y-0.5">
                    <Label htmlFor="step-whatsapp-day">Only between 9 am and 9 pm</Label>
                    <p className="text-xs text-muted-foreground">At night the automation waits here until 9 am in the workspace&apos;s time zone. Off: sent at any hour.</p>
                </div>
                <Switch id="step-whatsapp-day" checked={config.anyTime !== true} onCheckedChange={(checked) => onChange({ ...config, anyTime: !checked })} />
            </div>
            )}
        </div>
    );
}
