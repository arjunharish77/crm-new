"use client";

import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import type { SenderPrincipal, SendersAdminView } from "./types";

// Who may use one shared sender: roles, teams, people, and automations. Workspace admins can always
// use every shared sender, so they are not listed.
export function PrincipalPicker({ idPrefix, principals, value, onChange }: {
    idPrefix: string;
    principals: SendersAdminView["principals"];
    value: SenderPrincipal[];
    onChange: (next: SenderPrincipal[]) => void;
}) {
    const has = (type: SenderPrincipal["type"], id: string) => value.some((p) => p.type === type && p.id === id);
    const toggle = (type: SenderPrincipal["type"], id: string, on: boolean) => onChange(on ? [...value, { type, id }] : value.filter((p) => !(p.type === type && p.id === id)));
    const group = (title: string, type: SenderPrincipal["type"], items: Array<{ id: string; label: string }>) => (
        <fieldset className="min-w-0 space-y-1.5">
            <legend className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{title}</legend>
            {items.length ? (
                <div className="max-h-40 space-y-1.5 overflow-y-auto pr-1">
                    {items.map((item) => (
                        <div key={item.id} className="flex min-w-0 items-center gap-2">
                            <Checkbox id={`${idPrefix}-${type}-${item.id}`} checked={has(type, item.id)} onCheckedChange={(checked) => toggle(type, item.id, !!checked)} />
                            <Label htmlFor={`${idPrefix}-${type}-${item.id}`} className="min-w-0 break-all font-normal">{item.label}</Label>
                        </div>
                    ))}
                </div>
            ) : <p className="text-sm text-muted-foreground">None</p>}
        </fieldset>
    );
    return (
        <div className="grid min-w-0 gap-4 sm:grid-cols-2">
            {group("Roles", "ROLE", principals.roles.map((r) => ({ id: r.id, label: r.name })))}
            {group("Teams", "TEAM", principals.teams.map((t) => ({ id: t.id, label: t.name })))}
            {group("People", "USER", principals.users.map((u) => ({ id: u.id, label: `${u.name} (${u.email})` })))}
            {group("Automations", "AUTOMATION", [{ id: "WORKFLOW", label: "Workflows" }, { id: "API", label: "API" }])}
        </div>
    );
}
