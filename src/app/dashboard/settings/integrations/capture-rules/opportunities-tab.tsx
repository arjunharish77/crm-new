"use client";

import { useState } from "react";
import { FieldRulesTable } from "@/components/capture/field-rules-table";
import { EmptyState } from "@/components/common/empty-state";
import { Section } from "@/components/common/section";
import { ChoiceList } from "@/components/targets/choice-list";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ON_MATCH, ON_MATCH_LABELS, typeSettings, type CaptureSettings, type OnMatch, type OpportunityMatch } from "@/lib/capture/settings";
import type { CaptureSettingsPage } from "@/lib/server/capture/settings";

/** Per opportunity type: when an opportunity counts as the same one, what happens then, and a rule per field. */
export function OpportunitiesTab({ types, settings, onChange, disabled }: {
    types: CaptureSettingsPage["types"]; settings: CaptureSettings; onChange: (settings: CaptureSettings) => void; disabled?: boolean;
}) {
    const [chosen, setChosen] = useState(types.find((type) => type.isActive)?.id ?? types[0]?.id ?? "");
    const type = types.find((item) => item.id === chosen);
    if (!type) return <EmptyState title="No opportunity types yet" description="Add an opportunity type first. Its rules are then set here." />;

    const { rules, match } = typeSettings(settings, type.id);
    const change = (patch: Partial<{ rules: typeof rules; match: OpportunityMatch }>) => onChange({ ...settings, opportunity: { ...settings.opportunity, [type.id]: { rules, match, ...patch } } });
    const setMatch = (patch: Partial<OpportunityMatch>) => change({ match: { ...match, ...patch } });
    const openStages = type.stages.filter((stage) => !stage.isClosed && !stage.isWon);

    return (
        <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
                <Label htmlFor="capture-type">Opportunity type</Label>
                <Select value={type.id} onValueChange={setChosen}>
                    <SelectTrigger id="capture-type" className="w-64"><SelectValue /></SelectTrigger>
                    <SelectContent>{types.map((item) => <SelectItem key={item.id} value={item.id}>{item.name}{item.isActive ? "" : " (off)"}</SelectItem>)}</SelectContent>
                </Select>
            </div>
            <Card className="max-w-5xl gap-0 px-4 py-1">
                <Section layout="split" title="The same opportunity" description="It must be of the same lead and of this type. The newest open one is taken first.">
                    <div className="space-y-1">
                        <Label>These fields must also match</Label>
                        <ChoiceList label="Fields that must match" placeholder="None: the lead and type are enough" className="max-w-md" value={match.fields}
                            options={type.fields.filter((field) => field.key !== "stageId").map((field) => ({ id: field.key, label: field.label }))} onChange={(fields) => setMatch({ fields: fields.slice(0, 5) })} />
                        <p className="text-xs text-muted-foreground">Up to five, for example the course. A field that is empty on one side doesn&apos;t count.</p>
                    </div>
                    <div className="flex flex-wrap gap-x-5 gap-y-2 text-sm">
                        <label className="flex items-center gap-2"><Checkbox checked={match.won} disabled={disabled} onCheckedChange={(on) => setMatch({ won: on === true })} />Won ones count too</label>
                        <label className="flex items-center gap-2"><Checkbox checked={match.lost} disabled={disabled} onCheckedChange={(on) => setMatch({ lost: on === true })} />Lost ones count too</label>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                        <Label htmlFor="capture-days">Created in the last</Label>
                        <Input id="capture-days" type="number" inputMode="numeric" min={1} max={3650} className="w-24" value={match.days ?? ""} disabled={disabled}
                            onChange={(event) => { const days = Math.trunc(Number(event.target.value)); setMatch({ days: event.target.value === "" || !(days > 0) ? null : Math.min(days, 3650) }); }} />
                        <span>days</span><span className="text-xs text-muted-foreground">Empty: however old it is</span>
                    </div>
                </Section>
                <Section layout="split" title="When there is one" description="When there is none, a new opportunity is made.">
                    <div className="flex flex-wrap items-center gap-2">
                        <Select value={match.onMatch} disabled={disabled} onValueChange={(value) => setMatch({ onMatch: value as OnMatch, reopenStageId: value === "REOPEN" ? match.reopenStageId ?? openStages[0]?.id ?? null : null })}>
                            <SelectTrigger className="w-80 max-w-full" aria-label="When there is one"><SelectValue /></SelectTrigger>
                            <SelectContent>{ON_MATCH.map((value) => <SelectItem key={value} value={value}>{ON_MATCH_LABELS[value]}</SelectItem>)}</SelectContent>
                        </Select>
                        {match.onMatch === "REOPEN" ? (
                            <>
                                <span className="text-sm">in stage</span>
                                <Select value={match.reopenStageId ?? ""} disabled={disabled} onValueChange={(reopenStageId) => setMatch({ reopenStageId })}>
                                    <SelectTrigger className="w-56" aria-label="Stage to reopen it in"><SelectValue placeholder="Choose a stage" /></SelectTrigger>
                                    <SelectContent>{openStages.map((stage) => <SelectItem key={stage.id} value={stage.id}>{stage.name}</SelectItem>)}</SelectContent>
                                </Select>
                            </>
                        ) : null}
                    </div>
                    {match.onMatch === "REOPEN" && !match.won && !match.lost ? <p className="text-xs text-status-warning-foreground">Nothing is reopened yet: tick won or lost ones above.</p> : null}
                </Section>
            </Card>
            {match.onMatch === "NEW" ? <p className="text-sm text-muted-foreground">Every push makes a new opportunity of this type, so there are no field rules to set.</p>
                : <FieldRulesTable fields={type.fields} rules={rules} disabled={disabled} onChange={(next) => change({ rules: next })} />}
        </div>
    );
}
