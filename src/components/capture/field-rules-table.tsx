"use client";

import { Card } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { FIELD_RULE_LABELS, FIELD_RULES, ruleOf, type FieldRule, type FieldRules } from "@/lib/capture/rules";

const AS_WORKSPACE = "WORKSPACE";

/**
 * One rule per field, for a record that comes in again. With `workspace` the table is for one source: a field
 * follows the workspace's rule until it is given its own. `fixed`: fields that are never updated here, with the reason.
 */
export function FieldRulesTable({ fields, rules, workspace, fixed, onChange, disabled }: {
    fields: Array<{ key: string; label: string }>;
    rules: FieldRules;
    workspace?: FieldRules;
    fixed?: { keys: readonly string[]; why: string };
    onChange: (rules: FieldRules) => void;
    disabled?: boolean;
}) {
    const set = (key: string, value: string) => {
        const { [key]: _, ...rest } = rules;
        onChange(value === AS_WORKSPACE ? rest : { ...rest, [key]: value as FieldRule });
    };
    return (
        <Card className="max-w-3xl gap-0 overflow-hidden py-0">
            <Table>
                <TableHeader><TableRow className="max-md:hidden"><TableHead>Field</TableHead><TableHead className="w-64">When it comes in again</TableHead></TableRow></TableHeader>
                <TableBody>
                    {fields.map((field) => (
                        <TableRow key={field.key} className="max-md:block max-md:px-1 max-md:py-1">
                            <TableCell className="max-w-0 truncate max-md:block max-md:max-w-none max-md:pb-0" title={field.label}>{field.label}</TableCell>
                            <TableCell className="max-md:block">
                                {fixed?.keys.includes(field.key) ? <span className="text-sm text-muted-foreground">{fixed.why}</span> : <Select value={workspace ? rules[field.key] ?? AS_WORKSPACE : ruleOf(field.key, rules)} onValueChange={(value) => set(field.key, value)} disabled={disabled}>
                                    <SelectTrigger className="w-full" aria-label={`Rule for ${field.label}`}><SelectValue /></SelectTrigger>
                                    <SelectContent>
                                        {workspace ? <SelectItem value={AS_WORKSPACE}>As the workspace ({FIELD_RULE_LABELS[ruleOf(field.key, workspace)].toLowerCase()})</SelectItem> : null}
                                        {FIELD_RULES.map((rule) => <SelectItem key={rule} value={rule}>{FIELD_RULE_LABELS[rule]}</SelectItem>)}
                                    </SelectContent>
                                </Select>}
                            </TableCell>
                        </TableRow>
                    ))}
                </TableBody>
            </Table>
        </Card>
    );
}
