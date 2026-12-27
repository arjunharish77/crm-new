"use client";

import Link from "next/link";
import { useId } from "react";
import { Info, ShieldAlert } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { cn } from "@/lib/utils";
import { MODULE_NOUN, type DuplicateMode, type WizardModule } from "./import-mapping";

/** An enabled workspace duplicate rule (GET /api/settings/duplicate-rules). */
export interface WorkspaceDuplicateRule {
    id: string;
    entity: string;
    name: string;
    fields: string[];
    action: string;
    enabled: boolean;
}

// How the import engine finds "the same record" (findDuplicateForImport in lib/server/crm.ts).
export const IMPORT_MATCH: Record<WizardModule, { fields: string[]; text: string; missing: string }> = {
    LEAD: {
        fields: ["email"],
        text: "A row matches an existing lead when its Email is the same. Capitals and spaces around the email are ignored.",
        missing: "Rows without an email never match, so they are always added as new leads.",
    },
    OPPORTUNITY: {
        fields: ["leadId", "title"],
        text: "A row matches an existing opportunity when both its Lead ID and its Opportunity Title are exactly the same, capitals and spaces included.",
        missing: "Rows missing either value never match, so they are always added as new opportunities.",
    },
};

export function duplicateModeOptions(module: WizardModule): Array<{ value: DuplicateMode; title: string; text: string }> {
    const noun = MODULE_NOUN[module];
    return [
        { value: "SKIP", title: "Skip duplicates (recommended)", text: `If a row matches an existing ${noun.one}, the row is not imported and the existing ${noun.one} is left as it is.` },
        { value: "UPDATE", title: "Update the existing record", text: `If a row matches, the existing ${noun.one} gets the row's values. Empty cells don't clear anything, and do-not-contact settings are only ever turned on. Because this changes existing records, the import waits for an admin's approval before it runs.` },
        { value: "CREATE", title: "Always add as new", text: `Every row is added as a new ${noun.one}, even if it matches an existing one. This can create duplicates.` },
    ];
}

const FIELD_LABELS: Record<string, string> = {
    name: "Name", email: "Email", phone: "Phone", company: "Company", source: "Source", status: "Status",
    title: "Title", leadId: "Lead", opportunityTypeId: "Type", stageId: "Stage", priority: "Priority",
};

// Step 3: what happens to rows that match an existing record, how a match is found, and the
// workspace's own duplicate rules (enforced by the database on every save, imports included).
export function DuplicatesStep({ module, mode, onChange, matchFieldsMapped, rules }: {
    module: WizardModule;
    mode: DuplicateMode;
    onChange: (mode: DuplicateMode) => void;
    matchFieldsMapped: boolean;
    rules: WorkspaceDuplicateRule[] | null;
}) {
    const groupId = useId();
    const match = IMPORT_MATCH[module];
    const entity = module === "LEAD" ? "Lead" : "Opportunity";
    const activeRules = (rules ?? []).filter((rule) => rule.enabled && rule.entity === entity);
    return (
        <div className="min-w-0 space-y-4">
            <div>
                <h2 id={groupId} className="text-lg font-semibold">When a row matches an existing {MODULE_NOUN[module].one}</h2>
                <p className="mt-1 text-sm text-muted-foreground">{match.text} {match.missing}</p>
            </div>

            {!matchFieldsMapped ? (
                <Alert variant="info" data-match-unmapped>
                    <Info />
                    <AlertDescription>
                        {module === "LEAD" ? "No column is mapped to Email" : "Lead ID and Opportunity Title aren't both mapped"}, so no rows can match: every row will be added as new.
                    </AlertDescription>
                </Alert>
            ) : null}

            <RadioGroup aria-labelledby={groupId} value={mode} onValueChange={(value) => onChange(value as DuplicateMode)} className="gap-3">
                {duplicateModeOptions(module).map((option) => {
                    const id = `${groupId}-${option.value}`;
                    return (
                        <label key={option.value} htmlFor={id} data-mode={option.value}
                            className={cn("flex min-w-0 cursor-pointer items-start gap-3 rounded-lg border p-3", mode === option.value ? "border-primary bg-primary/5" : "border-border")}>
                            <RadioGroupItem id={id} value={option.value} className="mt-0.5" />
                            <span className="min-w-0">
                                <span className="block text-sm font-medium">{option.title}</span>
                                <span className="mt-0.5 block text-sm text-muted-foreground">{option.text}</span>
                            </span>
                        </label>
                    );
                })}
            </RadioGroup>

            {activeRules.length > 0 ? (
                <div data-workspace-rules className="min-w-0 rounded-lg border bg-card p-3">
                    <h3 className="flex items-center gap-2 text-sm font-medium"><ShieldAlert className="size-4 text-primary" aria-hidden />Your workspace’s duplicate rules also apply</h3>
                    <ul className="mt-2 space-y-1 text-sm">
                        {activeRules.map((rule) => (
                            <li key={rule.id} className="break-words">
                                <span className="font-medium">{rule.name}</span>
                                {" "}({rule.fields.map((field) => FIELD_LABELS[field] ?? field).join(" + ")}):{" "}
                                {rule.action === "BLOCK" ? "a matching row is not saved and is listed as failed in the row report." : "a matching row is saved and marked as a possible duplicate."}
                            </li>
                        ))}
                    </ul>
                    <p className="mt-2 text-xs text-muted-foreground">
                        The preview doesn’t check these rules. Manage them in{" "}
                        <Link href="/dashboard/settings/data/duplicates" className="text-primary hover:underline">Settings › Data › Duplicates</Link>.
                    </p>
                </div>
            ) : null}
        </div>
    );
}
