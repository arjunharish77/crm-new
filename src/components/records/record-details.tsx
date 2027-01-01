"use client";

import { useEffect, useState, type ReactNode } from "react";
import { sharedGet } from "@/lib/shared-lists";
import { fetchCached, invalidateViewsMetadataCache, SHORT_AGE_MS } from "@/lib/views-metadata-cache";
import { formatCustomFieldValue } from "@/components/common/custom-field-columns";
import { DescriptionList } from "@/components/common/section";
import { PhoneText } from "@/components/common/phone-text";
import { formatWorkspaceDate, formatWorkspaceDateTime, formatWorkspaceRelativeTime } from "@/lib/date-format";
import { formatMoney } from "@/lib/display/format";
import { statusDisplay } from "@/lib/display/status";
import { leadScoreDisplay } from "@/lib/display/score";
import { customKeyOf, DEFAULT_RECORD_LAYOUT, standardDetailField, type RecordDetailsObject, type RecordLayoutSettings } from "@/lib/record-details";
import type { Lead } from "@/types/leads";
import type { Opportunity } from "@/types/opportunities";

// Lead Details / Opportunity Details on the record pages and the read-only fields above Outcome on the
// Disposition form (owner decisions, 22 Dec 2026). The values come from the record as the API returned
// it, so field permissions already apply: a hidden field reads "Hidden" (standard) or is absent
// (custom). A custom field that was deleted or switched off is left out.

const LAYOUT_CACHE_KEY = "record-layout";

export type CustomFieldDefinition = { id: string; key: string; label: string; type?: string; fieldType?: string; entityTypeId?: string | null; isActive?: boolean; order?: number };

export function useRecordLayout(): { layout: RecordLayoutSettings; loaded: boolean } {
    const [state, setState] = useState<{ layout: RecordLayoutSettings; loaded: boolean }>({ layout: DEFAULT_RECORD_LAYOUT, loaded: false });
    useEffect(() => {
        let active = true;
        fetchCached(LAYOUT_CACHE_KEY, () => sharedGet<RecordLayoutSettings>("/settings/record-layout"))
            .then((layout) => { if (active) setState({ layout: { ...DEFAULT_RECORD_LAYOUT, ...(layout ?? {}) }, loaded: true }); })
            .catch(() => { if (active) setState({ layout: DEFAULT_RECORD_LAYOUT, loaded: true }); });
        return () => { active = false; };
    }, []);
    return state;
}

/** After an admin saves the settings, the next record page reads them fresh. */
export function forgetRecordLayout() {
    invalidateViewsMetadataCache(LAYOUT_CACHE_KEY);
}

export function useCustomFieldDefinitions(objectType: RecordDetailsObject): CustomFieldDefinition[] {
    const [fields, setFields] = useState<CustomFieldDefinition[]>([]);
    useEffect(() => {
        let active = true;
        fetchCached(`custom-fields:${objectType}`, () => sharedGet<CustomFieldDefinition[]>(`/custom-fields?objectType=${objectType}`), SHORT_AGE_MS)
            .then((rows) => { if (active) setFields(Array.isArray(rows) ? rows : []); })
            .catch(() => { if (active) setFields([]); });
        return () => { active = false; };
    }, [objectType]);
    return fields;
}

export type DetailValues = Partial<Record<string, ReactNode>>;

/** The rows to show, in the configured order. Pure, so it can be tested without rendering. */
export function recordDetailRows(input: {
    objectType: RecordDetailsObject;
    keys: string[];
    values: DetailValues;
    customValues?: Record<string, unknown> | null;
    customFields: CustomFieldDefinition[];
    typeId?: string | null;
}): { key: string; label: string; value: ReactNode }[] {
    const rows: { key: string; label: string; value: ReactNode }[] = [];
    for (const entry of input.keys) {
        const custom = customKeyOf(entry);
        if (custom === null) {
            const field = standardDetailField(input.objectType, entry);
            if (field) rows.push({ key: entry, label: field.label, value: input.values[entry] ?? null });
            continue;
        }
        const definition = input.customFields.find((field) => field.key === custom);
        if (!definition || definition.isActive === false) continue;
        if (definition.entityTypeId && definition.entityTypeId !== input.typeId) continue;
        rows.push({ key: entry, label: definition.label, value: formatCustomFieldValue(definition.type ?? definition.fieldType, input.customValues?.[custom]) });
    }
    return rows;
}

export function RecordDetailsList({ objectType, keys, values, customValues, typeId }: {
    objectType: RecordDetailsObject;
    keys: string[];
    values: DetailValues;
    customValues?: Record<string, unknown> | null;
    typeId?: string | null;
}) {
    const customFields = useCustomFieldDefinitions(objectType);
    const rows = recordDetailRows({ objectType, keys, values, customValues, customFields, typeId });
    if (!rows.length) return <p className="py-2 text-sm text-muted-foreground">No fields chosen.</p>;
    return <DescriptionList compact items={rows.map((row) => ({ label: row.label, value: row.value }))} />;
}

const hidden = (record: Record<string, unknown>, field: string) => record[`${field}Hidden`] === true;
const or = (record: Record<string, unknown>, field: string, value: ReactNode): ReactNode => (hidden(record, field) ? "Hidden" : value);

/** Standard lead values. `openValue` only where the page knows the lead's open opportunities. */
export function leadDetailValues(lead: Lead, context: { statusLabel?: (status: string) => string; openValue?: number | null } = {}): DetailValues {
    const record = lead as unknown as Record<string, unknown>;
    const shown = leadScoreDisplay(lead);
    const band = lead.predictiveScore ? statusDisplay("scoreBand", lead.predictiveScore.scoreBand) : null;
    return {
        score: shown.kind === "NONE" ? null : shown.kind === "RULE" ? `${shown.value} (rules)` : `${shown.value} · ${band?.label}`,
        lastActivityAt: lead.lastActivityAt ? formatWorkspaceRelativeTime(lead.lastActivityAt) : "None yet",
        openValue: context.openValue ? formatMoney(context.openValue) : null,
        company: or(record, "company", lead.company),
        source: or(record, "source", lead.source),
        createdAt: formatWorkspaceDate(lead.createdAt),
        status: or(record, "status", lead.status ? (context.statusLabel ? context.statusLabel(lead.status) : lead.status) : null),
        owner: lead.ownerName ?? (lead.ownerId ? null : "Unassigned"),
        email: or(record, "email", lead.email),
        phone: lead.phone ? <PhoneText value={lead.phone} /> : lead.phoneHidden ? "Hidden" : null,
        tags: or(record, "tags", lead.tags?.length ? lead.tags.join(", ") : null),
        updatedAt: lead.updatedAt ? formatWorkspaceDateTime(lead.updatedAt) : null,
    };
}

/** Standard opportunity values; the page passes what it knows better (stage list, overdue rule). */
export function opportunityDetailValues(opportunity: Opportunity, context: { probability?: number | null; stageName?: string | null; closeOverdue?: boolean } = {}): DetailValues {
    const record = opportunity as unknown as Record<string, unknown>;
    const score = opportunity.predictiveScore;
    const band = score ? statusDisplay("scoreBand", score.scoreBand) : null;
    const probability = context.probability ?? opportunity.probability ?? opportunity.stage?.probability ?? null;
    return {
        amount: or(record, "amount", formatMoney(opportunity.amount ?? 0)),
        expectedCloseDate: or(record, "expectedCloseDate", opportunity.expectedCloseDate
            ? <span className={context.closeOverdue ? "text-destructive" : undefined}>{context.closeOverdue ? "Overdue · " : ""}{formatWorkspaceDate(opportunity.expectedCloseDate)}</span>
            : null),
        probability: probability === null || probability === undefined ? null : `${probability}%`,
        score: score?.winProbability != null ? `${Math.round(score.winProbability)} · ${band?.label}` : null,
        priority: or(record, "priority", opportunity.priority ? statusDisplay("priority", opportunity.priority).label : null),
        type: opportunity.opportunityType?.name ?? null,
        createdAt: formatWorkspaceDate(opportunity.createdAt),
        stage: context.stageName ?? opportunity.stage?.label ?? opportunity.stage?.name ?? null,
        owner: opportunity.owner?.name ?? opportunity.ownerName ?? (opportunity.ownerId ? null : "Unassigned"),
        email: or(record, "email", opportunity.email),
        phone: opportunity.phone ? <PhoneText value={opportunity.phone} /> : opportunity.phoneHidden ? "Hidden" : null,
        tags: or(record, "tags", opportunity.tags?.length ? opportunity.tags.join(", ") : null),
        updatedAt: opportunity.updatedAt ? formatWorkspaceDateTime(opportunity.updatedAt) : null,
    };
}
