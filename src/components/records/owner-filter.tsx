"use client";

import { UserRound } from "lucide-react";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select";
import { isTenantAdminPermissions } from "@/lib/tenant-admin";

type Viewer = { id?: string; isTenantAdmin?: boolean | null; isPlatformAdmin?: boolean | null; hasReports?: boolean | null; role?: unknown } | null | undefined;

/** Whether this person's record access goes past their own records (the server's rule, record-scope.ts). */
export function seesOthersRecords(user: Viewer): boolean {
    if (!user) return false;
    const permissions = (user.role && typeof user.role === "object" ? (user.role as { permissions?: any }).permissions : null) ?? null;
    if (permissions?.isPartnerRole) return false;
    if (user.isTenantAdmin || user.isPlatformAdmin || isTenantAdminPermissions(permissions)) return true;
    return !!user.hasReports || permissions?.recordAccess !== "OWN";
}

/** The owner choice as one more filter group: "" = everyone, "me" = the signed-in person, else a person's id. */
export function ownerFilterGroup(owner: string, userId: string | null | undefined) {
    const value = owner === "me" ? userId : owner;
    return value ? { id: "owner", logic: "AND" as const, conditions: [{ id: "owner", field: "ownerId", operator: "equals", value }] } : null;
}

export type OwnerOption = { id: string; name?: string | null; email?: string | null };

// Whose records a list shows: everyone's, mine or one person's. A choice for people who see more than
// their own records; the server still limits what comes back.
export function OwnerFilter({ value, onChange, users, currentUserId }: { value: string; onChange: (value: string) => void; users: readonly OwnerOption[]; currentUserId?: string | null }) {
    const selected = value === "" ? "everyone" : value === currentUserId ? "me" : value;
    const others = users.filter((user) => user.id !== currentUserId).map((user) => ({ id: user.id, label: user.name || user.email || "Unnamed user" })).sort((a, b) => a.label.localeCompare(b.label));
    const known = selected === "everyone" || selected === "me" || others.some((user) => user.id === selected);
    return (
        <Select value={selected} onValueChange={(next) => { if (next) onChange(next === "everyone" ? "" : next); }}>
            <SelectTrigger size="sm" aria-label="Owner" className="w-auto max-w-48 gap-1.5">
                <UserRound className="size-3.5 shrink-0" aria-hidden />
                <SelectValue />
            </SelectTrigger>
            <SelectContent>
                <SelectItem value="everyone">Everyone</SelectItem>
                <SelectItem value="me">Me</SelectItem>
                {others.length ? <SelectGroup><SelectLabel>A person</SelectLabel>{others.map((user) => <SelectItem key={user.id} value={user.id}>{user.label}</SelectItem>)}</SelectGroup> : null}
                {known ? null : <SelectItem value={selected}>A former user</SelectItem>}
            </SelectContent>
        </Select>
    );
}
