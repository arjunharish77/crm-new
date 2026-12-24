"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useAuth } from "@/providers/auth-provider";
import { apiFetch } from "@/lib/api";
import { canUseModule, effectiveModuleLevels } from "@/lib/module-access";
import { fieldPermissionMap } from "@/lib/field-permission-map";
import { hasTemplateActions, templateAllows, type TemplateAction, type TemplateRecordModule } from "@/lib/template-actions";

// What the signed-in person may do with leads, opportunities and activities, for hiding buttons they
// can't use (21 Dec 2026). The same rules the server enforces: the role's module level (view / export
// need "read", create / edit / import "write", delete "full") and the permission template's actions,
// per opportunity / activity type when given. Admins can do everything. Until the user has loaded,
// nothing is hidden (the server refuses regardless).
export function useRecordAccess() {
    const { user } = useAuth();
    const levels = useMemo(() => effectiveModuleLevels(user as any), [user]);

    const can = useCallback((module: TemplateRecordModule, action: TemplateAction, typeId?: string | null) => {
        if (!user) return true;
        const need = action === "delete" ? "full" : action === "view" || action === "export" ? "read" : "write";
        return canUseModule(user as any, module, need, levels) && templateAllows(user as any, module, action, typeId);
    }, [user, levels]);

    // Changing the owner: Edit on the record and an Owner field that isn't read-only or hidden. For an
    // opportunity the server checks the module-wide Owner rule and the type's rule separately (a type
    // can't loosen a read-only module-wide Owner), so this does too.
    const canChangeOwner = useCallback((module: "leads" | "opportunities", typeId?: string | null) => {
        if (!user) return true;
        if ((user as any).isTenantAdmin || (user as any).isPlatformAdmin) return true;
        if (!can(module, "edit", typeId)) return false;
        const scopes = module === "opportunities" && typeId ? [null, typeId] : [typeId ?? null];
        return scopes.every((scope) => {
            const access = fieldPermissionMap(user as any, module, scope).ownerId;
            return access !== "readonly" && access !== "hidden";
        });
    }, [user, can]);

    // Notes on a record need its module at "Create and edit" or more (the server's rule).
    const canWriteNotes = useCallback((module: TemplateRecordModule) => !user || canUseModule(user as any, module, "write", levels), [user, levels]);

    return { can, canChangeOwner, canWriteNotes };
}

type TypeRow = { id: string; isSystem?: boolean; isActive?: boolean };
const TYPE_PATHS = { opportunities: "/opportunity-types", activities: "/activity-types" } as const;
const TYPE_CACHE_MS = 5 * 60 * 1000;
const typeCache = new Map<string, { at: number; promise: Promise<TypeRow[] | null> }>();

function loadTypes(module: keyof typeof TYPE_PATHS): Promise<TypeRow[] | null> {
    const path = TYPE_PATHS[module];
    const cached = typeCache.get(path);
    if (cached && Date.now() - cached.at < TYPE_CACHE_MS) return cached.promise;
    const promise = apiFetch<TypeRow[]>(path)
        .then((rows) => (Array.isArray(rows) ? rows : null))
        .catch(() => { typeCache.delete(path); return null; });
    typeCache.set(path, { at: Date.now(), promise });
    return promise;
}

// Whether the person may do something with at least one opportunity / activity type. Template actions
// for these modules exist only per type, so without the type list a template that denies Create (or
// Export) on every type would still show a form with nothing to pick, or make an empty file. The list is fetched only
// for a non-admin with template actions (cached for 5 minutes); until it loads, the module level decides.
export function useCanAnyType(module: "opportunities" | "activities", action: "create" | "export"): boolean {
    const { user } = useAuth();
    const { can } = useRecordAccess();
    const admin = !!(user as any)?.isTenantAdmin || !!(user as any)?.isPlatformAdmin;
    const needsTypes = !!user && !admin && hasTemplateActions(user as any);
    const [types, setTypes] = useState<TypeRow[] | null>(null);
    useEffect(() => {
        if (!needsTypes) return;
        let active = true;
        loadTypes(module).then((rows) => { if (active) setTypes(rows); });
        return () => { active = false; };
    }, [module, needsTypes]);
    if (!can(module, action)) return false;
    if (!needsTypes || !types) return true;
    // Activity forms offer only the user-loggable types (not system ones, not inactive ones).
    const pickable = module === "activities" && action === "create" ? types.filter((type) => !type.isSystem && type.isActive !== false) : types;
    return pickable.some((type) => can(module, action, type.id));
}

export const useCanCreateAnyType = (module: "opportunities" | "activities") => useCanAnyType(module, "create");
