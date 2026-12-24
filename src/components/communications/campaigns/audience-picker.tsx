"use client";

import { useEffect, useMemo, useState } from "react";
import { nanoid } from "nanoid";
import { apiFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { OptionSelect } from "@/components/communications/shared/option-select";
import { FilterBuilder } from "@/components/filters/filter-builder";
import { getSmartViewFields } from "@/components/views/smart-view-fields";
import { useLeadStatusOptions } from "@/hooks/use-lead-status-options";
import type { FilterConfig, FilterOperator } from "@/types/filters";
import { EXCLUSION_REASON_TEXT, apiProblem, formatNumber, type AudiencePreviewView, type CampaignAudience, type FilterAstGroup } from "@/components/communications/campaigns/types";

// Communications P3 WP-3O: the WP-3D audience picker. CRM records only (P3-Q16): a lead list, a saved
// view (its leads or opportunities tab), a lead filter, or opportunities matching a filter (the recipient
// is the linked lead's email). "Preview" asks POST /api/communications/audiences/preview: the exact record
// count under your record access, the eligibility breakdown over the first records, and masked samples.
// Nothing is saved or sent by a preview.
// UI audit 2026-12-16: CA-11 the shared Select (SELECT_CLASS is gone), CA-03 field names in words.

const FIELD_MODULE: Record<string, string> = { leads: "Lead", opportunities: "Opportunity" };

/** "leads.firstName" -> "Lead first name", "opportunities.stageId" -> "Opportunity stage" (CA-03). */
export function audienceFieldLabel(path: string): string {
  const [module, ...rest] = path.split(".");
  const key = rest.length ? rest.join(".") : module;
  const words = key
    .replace(/^cf_/, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_.-]+/g, " ")
    .trim()
    .toLowerCase()
    .replace(/ id$/, "");
  const owner = rest.length ? FIELD_MODULE[module] : undefined;
  const text = owner ? `${owner} ${words}` : words;
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : path;
}

type Option = { id: string; name: string };
type SourceType = CampaignAudience["type"];

const SOURCE_LABELS: Record<SourceType, string> = {
  LEAD_LIST: "A lead list",
  SAVED_VIEW: "A saved view",
  FILTER: "Leads matching a filter",
  OPPORTUNITY: "Opportunities matching a filter (emails go to the linked lead)",
};

/** CRM filter AST (one level of groups) ↔ the FilterBuilder's single group. */
export function astToFilterConfig(groups: FilterAstGroup[] | undefined): FilterConfig {
  const group = groups?.[0];
  return {
    logic: group?.logic === "OR" ? "OR" : "AND",
    conditions: (group?.conditions ?? []).map((condition) => ({ id: nanoid(8), field: condition.field, operator: (condition.operator ?? "equals") as FilterOperator, value: condition.value ?? "" })),
  };
}

export function filterConfigToAst(config: FilterConfig): FilterAstGroup[] {
  const conditions = config.conditions.filter((condition) => condition.field).map((condition) => ({ field: condition.field, operator: condition.operator, value: condition.value }));
  return conditions.length ? [{ logic: config.logic, conditions }] : [];
}

function asOptions(value: unknown): Option[] {
  const rows = Array.isArray(value) ? value : Array.isArray((value as { items?: unknown })?.items) ? (value as { items: unknown[] }).items : [];
  return rows
    .map((row) => row as { id?: unknown; name?: unknown })
    .filter((row) => typeof row.id === "string" || typeof row.id === "number")
    .map((row) => ({ id: String(row.id), name: typeof row.name === "string" && row.name ? row.name : String(row.id) }));
}

/**
 * CA-16 (21 Dec 2026): a filter audience with no condition goes to every lead (or opportunity) the
 * person can see. The picker warns, and the composer asks before submitting.
 */
export function audienceTargetsEveryone(audience: CampaignAudience | null | undefined): boolean {
  if (!audience || (audience.type !== "FILTER" && audience.type !== "OPPORTUNITY")) return false;
  const groups = Array.isArray(audience.filters) ? (audience.filters as Array<{ conditions?: unknown[] }>) : [];
  return !groups.some((group) => Array.isArray(group?.conditions) && group.conditions.length > 0);
}

export function AudiencePreviewSummary({ preview }: { preview: AudiencePreviewView }) {
  const reasons = Object.entries(preview.sample.byReason).filter(([, count]) => count > 0);
  return (
    <div className="space-y-3 rounded-lg border bg-muted/30 p-3 text-sm" data-audience-preview>
      <p>
        <span className="text-lg font-semibold tabular-nums">{formatNumber(preview.totalRecords)}</span>{" "}
        {preview.module === "OPPORTUNITY" ? "opportunities" : "leads"} match, counted under your record access.
      </p>
      <p className="text-muted-foreground">
        {preview.sample.complete ? "Checked all of them: " : `Checked the first ${formatNumber(preview.sample.records)}: `}
        <span className="font-medium text-foreground">{formatNumber(preview.sample.eligible)} can be emailed</span>, {formatNumber(preview.sample.excluded)} can&apos;t.
        {" "}Eligibility is checked again when the campaign sends.
      </p>
      {reasons.length ? (
        <div>
          <p className="text-xs font-medium text-muted-foreground">Why some can&apos;t be emailed</p>
          <ul className="mt-1 space-y-0.5">
            {reasons.map(([reason, count]) => <li key={reason} className="flex justify-between gap-3"><span>{EXCLUSION_REASON_TEXT[reason] ?? reason}</span><span className="tabular-nums">{formatNumber(count)}</span></li>)}
          </ul>
        </div>
      ) : null}
      {preview.samples.length ? (
        <div>
          <p className="text-xs font-medium text-muted-foreground">Examples (addresses masked)</p>
          <ul className="mt-1 space-y-0.5">
            {preview.samples.map((sample) => (
              <li key={`${sample.entityType}:${sample.entityId}`} className="flex flex-wrap justify-between gap-2">
                <span className="font-mono text-xs">{sample.address ?? "no address"}</span>
                {sample.eligible ? <Badge tone="success">Can be emailed</Badge> : <Badge tone="neutral">{EXCLUSION_REASON_TEXT[sample.reason ?? ""] ?? sample.reason ?? "Excluded"}</Badge>}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {preview.fields.length ? <p className="text-xs text-muted-foreground">Fields used: {preview.fields.map(audienceFieldLabel).join(", ")}</p> : null}
    </div>
  );
}

/** What an audience never includes; the composer shows it under the section's title. */
export const AUDIENCE_HELP = "Only records in this CRM. People marked Do not Email, suppressed addresses and duplicates are left out when the campaign sends.";

export function AudiencePicker({ id, value, onChange, previewContext, error, disabled, helpHidden = false }: {
  id: string;
  value: CampaignAudience | null;
  onChange: (audience: CampaignAudience | null) => void;
  /** What personalisation the preview checks for field access (the template and the texts). */
  previewContext: { templateIds: string[]; subject: string; body: string };
  error?: string | null;
  disabled?: boolean;
  /** The caller shows AUDIENCE_HELP itself; here it is kept for screen readers only. */
  helpHidden?: boolean;
}) {
  const type: SourceType | "" = value?.type ?? "";
  const [lists, setLists] = useState<Option[] | null>(null);
  const [views, setViews] = useState<Option[] | null>(null);
  const statuses = useLeadStatusOptions();
  const [preview, setPreview] = useState<AudiencePreviewView | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const viewModule = value?.type === "SAVED_VIEW" ? value.module ?? "LEADS" : "LEADS";

  useEffect(() => {
    if (type === "LEAD_LIST" && lists === null) apiFetch("/lead-lists").then((rows) => setLists(asOptions(rows))).catch(() => setLists([]));
  }, [type, lists]);
  useEffect(() => {
    if (type !== "SAVED_VIEW") return;
    let active = true;
    apiFetch(`/saved-views?module=${viewModule}`).then((rows) => { if (active) setViews(asOptions(rows)); }).catch(() => { if (active) setViews([]); });
    return () => { active = false; };
  }, [type, viewModule]);
  useEffect(() => { setPreview(null); }, [value]);

  const fields = useMemo(() => getSmartViewFields(type === "OPPORTUNITY" ? "OPPORTUNITIES" : "LEADS", { leadStatuses: statuses }), [type, statuses]);

  const setType = (next: string) => {
    if (next === "LEAD_LIST") onChange({ type: "LEAD_LIST", leadListId: "" });
    else if (next === "SAVED_VIEW") onChange({ type: "SAVED_VIEW", savedViewId: "", module: "LEADS" });
    else if (next === "FILTER") onChange({ type: "FILTER", filters: [] });
    else if (next === "OPPORTUNITY") onChange({ type: "OPPORTUNITY", filters: [] });
    else onChange(null);
  };

  const ready = !!value && (value.type === "LEAD_LIST" ? !!value.leadListId : value.type === "SAVED_VIEW" ? !!value.savedViewId : true);

  const runPreview = async () => {
    if (!value || !ready) return;
    setPreviewing(true);
    setPreviewError(null);
    try {
      const body = {
        source: value,
        ...(previewContext.templateIds.length ? { templateIds: previewContext.templateIds.slice(0, 4) } : {}),
        ...(previewContext.subject ? { subject: previewContext.subject } : {}),
        ...(previewContext.body ? { body: previewContext.body } : {}),
        samples: 5,
      };
      setPreview(await apiFetch<AudiencePreviewView>("/communications/audiences/preview", { method: "POST", body: JSON.stringify(body) }));
    } catch (caught) {
      const problem = apiProblem(caught, "The preview couldn't be made.");
      setPreviewError(problem.fields.length ? `${problem.message} (${problem.fields.join(", ")})` : problem.message);
    } finally {
      setPreviewing(false);
    }
  };

  const describedBy = [error ? `${id}-error` : null, `${id}-help`].filter(Boolean).join(" ");
  return (
    <fieldset className="min-w-0 space-y-3" aria-describedby={describedBy}>
      {/* The section it sits in is titled "Audience", so the group's own name is for screen readers. */}
      <legend className="sr-only">Audience</legend>
      <p id={`${id}-help`} className={helpHidden ? "sr-only" : "text-xs text-muted-foreground"}>{AUDIENCE_HELP}</p>
      {/* One line: who receives it, the list or view, and the preview. */}
      <div className="flex flex-wrap items-end gap-3">
        <div className="flex w-full flex-col gap-1 sm:w-72">
          <label htmlFor={id} className="text-xs font-medium">Who receives it<span aria-hidden className="text-destructive"> *</span></label>
          <OptionSelect id={id} value={type} disabled={disabled} aria-invalid={error ? true : undefined} aria-required onValueChange={setType} placeholder="Choose…"
            options={(Object.keys(SOURCE_LABELS) as SourceType[]).map((key) => ({ value: key, label: SOURCE_LABELS[key] }))} />
        </div>
        {value?.type === "LEAD_LIST" ? (
          <div className="flex w-full flex-col gap-1 sm:w-72">
            <label htmlFor={`${id}-list`} className="text-xs font-medium">Lead list</label>
            <OptionSelect id={`${id}-list`} value={value.leadListId} disabled={disabled || lists === null || !lists.length} onValueChange={(next) => onChange({ type: "LEAD_LIST", leadListId: next })}
              placeholder={lists === null ? "Loading…" : lists.length ? "Choose a list…" : "No lists yet"}
              options={(lists ?? []).map((list) => ({ value: list.id, label: list.name }))} />
          </div>
        ) : null}
        {value?.type === "SAVED_VIEW" ? (
          <>
            <div className="flex w-full flex-col gap-1 sm:w-72">
              <label htmlFor={`${id}-view-module`} className="text-xs font-medium">Records</label>
              <OptionSelect id={`${id}-view-module`} value={viewModule} disabled={disabled} onValueChange={(next) => onChange({ type: "SAVED_VIEW", savedViewId: "", module: next === "OPPORTUNITIES" ? "OPPORTUNITIES" : "LEADS" })}
                options={[{ value: "LEADS", label: "Leads" }, { value: "OPPORTUNITIES", label: "Opportunities (emails go to the linked lead)" }]} />
            </div>
            <div className="flex w-full flex-col gap-1 sm:w-72">
              <label htmlFor={`${id}-view`} className="text-xs font-medium">Saved view</label>
              <OptionSelect id={`${id}-view`} value={value.savedViewId} disabled={disabled || views === null || !views.length} onValueChange={(next) => onChange({ type: "SAVED_VIEW", savedViewId: next, module: viewModule })}
                placeholder={views === null ? "Loading…" : views.length ? "Choose a view…" : "No saved views"}
                options={(views ?? []).map((view) => ({ value: view.id, label: view.name }))} />
            </div>
          </>
        ) : null}
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Button type="button" variant="outline" size="sm" onClick={runPreview} disabled={!ready || disabled} isLoading={previewing}>Preview audience</Button>
          <span className="text-xs text-muted-foreground">Counts and masked examples; nothing is sent.</span>
        </div>
      </div>
      {value?.type === "FILTER" || value?.type === "OPPORTUNITY" ? (
        <div className="rounded-lg border p-3">
          {audienceTargetsEveryone(value) ? (
            <p role="status" className="mb-2 flex flex-wrap items-center gap-2 rounded-md border border-status-warning bg-status-warning/30 px-2 py-1.5 text-xs" data-audience-everyone>
              <Badge tone="warning">No conditions</Badge>
              <span>
                This sends to every {value.type === "FILTER" ? "lead" : "opportunity's lead"} you can see{preview ? ` (${formatNumber(preview.totalRecords)} ${preview.module === "OPPORTUNITY" ? "opportunities" : "leads"})` : ""}. Add a condition to narrow it{preview ? "" : ", or preview the audience to see how many"}.
              </span>
            </p>
          ) : <p className="mb-2 text-xs text-muted-foreground">Only records matching these conditions receive it.</p>}
          <FilterBuilder fields={fields} value={astToFilterConfig(value.filters)} onChange={(config) => onChange({ type: value.type, filters: filterConfigToAst(config) })} />
        </div>
      ) : null}
      {error ? <p id={`${id}-error`} className="text-xs text-destructive">{error}</p> : null}
      {/* The region is always there for screen readers; empty, it takes no room (the negative margin
          cancels the gap above it). */}
      <div aria-live="polite" className="-mt-3 min-w-0 [&:not(:empty)]:mt-0">
        {previewError ? <p role="alert" className="text-sm text-destructive">{previewError}</p> : null}
        {preview ? <AudiencePreviewSummary preview={preview} /> : null}
      </div>
    </fieldset>
  );
}
