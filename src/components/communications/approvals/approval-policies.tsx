"use client";

import { useCallback, useEffect, useState } from "react";
import { Plus, Stamp } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { FormField } from "@/components/common/form-field";
import { StandardDialog } from "@/components/common/standard-dialog";
import { useConfirm } from "@/components/common/dialogs-provider";
import { StatusBadge } from "@/components/common/status-badge";
import { OptionSelect } from "@/components/communications/shared/option-select";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";

// Communications P3 WP-3H/3O: approval rules for email campaigns (P3_PLAN §6.9). Off by default (P3-Q4):
// with no enabled rule, a submitted campaign is approved without review. A rule sends matching campaigns
// for review: by purpose, recipient count, budget, or repeating campaigns only; one or two levels, each
// by any approver, named roles or named people (always with "Email campaigns: Approve"). Nobody approves
// their own campaign, and one person can't approve both levels. Workspace admins only; every change is
// audited; removing a rule archives it.
// UI audit 2026-12-16: the shared Select (CA-11), StatusBadge and one loading style (X-02).

export type ApproverRuleView = { kind: "ANY_APPROVER" } | { kind: "ROLES"; roleIds: string[] } | { kind: "USERS"; userIds: string[] };
export type PolicyView = {
  id: string;
  name: string;
  enabled: boolean;
  priority: number;
  version: number;
  conditions: { purposes?: string[]; minRecipients?: number; minBudgetCredits?: number; recurringOnly?: true };
  levels: Array<{ approvers: ApproverRuleView }>;
  archivedAt: string | null;
};
type Named = { id: string; name: string };

const PURPOSES: Array<{ key: string; label: string }> = [
  { key: "MARKETING", label: "Marketing" },
  { key: "BUSINESS_COMMUNICATION", label: "Business communication" },
  { key: "TRANSACTIONAL", label: "Transactional" },
];

const POLICY_ERRORS: Record<string, string> = {
  APPROVER_NOT_FOUND: "A chosen role or person isn't in this workspace (or isn't active).",
  POLICY_VERSION_CONFLICT: "Someone else changed this rule. Reload and try again.",
  POLICY_ARCHIVED: "This rule was removed.",
  INVALID_INPUT: "Some of the details aren't valid.",
};

export function conditionsText(policy: Pick<PolicyView, "conditions">): string {
  const parts: string[] = [];
  const c = policy.conditions ?? {};
  if (c.purposes?.length) parts.push(`purpose ${c.purposes.map((key) => PURPOSES.find((p) => p.key === key)?.label.toLowerCase() ?? key).join(" or ")}`);
  if (c.minRecipients) parts.push(`${c.minRecipients.toLocaleString("en-IN")} or more recipients`);
  if (c.minBudgetCredits) parts.push(`a budget of ${c.minBudgetCredits.toLocaleString("en-IN")} or more credits`);
  if (c.recurringOnly) parts.push("repeating campaigns");
  return parts.length ? `Campaigns with ${parts.join(", ")}` : "Every email campaign";
}

export function levelsText(policy: Pick<PolicyView, "levels">, roles: Named[] = [], users: Named[] = []): string {
  return policy.levels.map((level, index) => {
    const rule = level.approvers;
    const who = rule.kind === "ANY_APPROVER" ? "any approver"
      : rule.kind === "ROLES" ? `role ${rule.roleIds.map((id) => roles.find((role) => role.id === id)?.name ?? "unknown").join(" or ")}`
        : rule.userIds.map((id) => users.find((user) => user.id === id)?.name ?? "unknown person").join(" or ");
    return policy.levels.length > 1 ? `Level ${index + 1}: ${who}` : `Approved by ${who}`;
  }).join("; ");
}

type Draft = { name: string; enabled: boolean; priority: string; purposes: string[]; minRecipients: string; minBudgetCredits: string; recurringOnly: boolean; levels: ApproverRuleView[] };

function draftFrom(policy: PolicyView | null): Draft {
  return {
    name: policy?.name ?? "",
    enabled: policy?.enabled ?? false,
    priority: String(policy?.priority ?? 100),
    purposes: policy?.conditions.purposes ?? [],
    minRecipients: policy?.conditions.minRecipients ? String(policy.conditions.minRecipients) : "",
    minBudgetCredits: policy?.conditions.minBudgetCredits ? String(policy.conditions.minBudgetCredits) : "",
    recurringOnly: policy?.conditions.recurringOnly === true,
    levels: policy?.levels.map((level) => level.approvers) ?? [{ kind: "ANY_APPROVER" }],
  };
}

export function policyPayload(draft: Draft) {
  const n = (value: string) => (value.trim() ? Math.round(Number(value)) : undefined);
  const conditions = {
    ...(draft.purposes.length ? { purposes: draft.purposes } : {}),
    ...(n(draft.minRecipients) ? { minRecipients: n(draft.minRecipients) } : {}),
    ...(n(draft.minBudgetCredits) ? { minBudgetCredits: n(draft.minBudgetCredits) } : {}),
    ...(draft.recurringOnly ? { recurringOnly: true as const } : {}),
  };
  return { name: draft.name.trim(), enabled: draft.enabled, priority: Math.max(0, Math.min(1000, Math.round(Number(draft.priority) || 100))), conditions, levels: draft.levels.map((approvers) => ({ approvers })) };
}

function PolicyDialog({ open, policy, roles, users, onClose, onSaved }: { open: boolean; policy: PolicyView | null; roles: Named[]; users: Named[]; onClose: () => void; onSaved: () => void }) {
  const [draft, setDraft] = useState<Draft>(() => draftFrom(policy));
  const [error, setError] = useState<string | null>(null);
  const [nameError, setNameError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) { setDraft(draftFrom(policy)); setError(null); setNameError(null); } }, [open, policy]);
  const setLevel = (index: number, rule: ApproverRuleView) => setDraft((value) => ({ ...value, levels: value.levels.map((level, i) => (i === index ? rule : level)) }));
  const save = async () => {
    if (!draft.name.trim()) { setNameError("Give the rule a name."); return; }
    const emptyPick = draft.levels.some((rule) => (rule.kind === "ROLES" && !rule.roleIds.length) || (rule.kind === "USERS" && !rule.userIds.length));
    if (emptyPick) { setError("Pick at least one role or person for each level that names them."); return; }
    setBusy(true);
    setError(null);
    try {
      const body = policyPayload(draft);
      if (policy) await apiFetch(`/communications/approval-policies/${encodeURIComponent(policy.id)}`, { method: "PATCH", body: JSON.stringify({ ...body, expectedVersion: policy.version }) });
      else await apiFetch("/communications/approval-policies", { method: "POST", body: JSON.stringify(body) });
      toast.success(policy ? "Rule saved" : "Rule added");
      onSaved();
    } catch (caught) {
      const code = (caught as { body?: { errorCode?: string } })?.body?.errorCode;
      setError((code && POLICY_ERRORS[code]) || (caught as Error)?.message || "The rule couldn't be saved.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <StandardDialog open={open} onClose={onClose} title={policy ? `Edit rule: ${policy.name}` : "New approval rule"} subtitle="Campaigns that match every condition go for review when submitted." maxWidth="sm"
      actions={<><Button variant="outline" onClick={onClose}>Cancel</Button><Button onClick={save} isLoading={busy}>Save rule</Button></>}>
      <div className="space-y-4">
        <FormField id="policy-name" label="Name" required error={nameError}>
          <Input aria-label="Name" value={draft.name} maxLength={120} onChange={(event) => { setDraft({ ...draft, name: event.target.value }); setNameError(null); }} />
        </FormField>
        <label className="flex items-center justify-between gap-3 text-sm">
          <span>Turned on</span>
          <Switch checked={draft.enabled} onCheckedChange={(checked) => setDraft({ ...draft, enabled: checked })} aria-label="Rule turned on" />
        </label>
        <fieldset className="space-y-2">
          <legend className="text-sm font-medium">Conditions (all must hold; none means every campaign)</legend>
          <div className="flex flex-wrap gap-3">
            {PURPOSES.map((purpose) => (
              <label key={purpose.key} className="inline-flex items-center gap-2 text-sm">
                <Checkbox checked={draft.purposes.includes(purpose.key)} onCheckedChange={(checked) => setDraft({ ...draft, purposes: checked === true ? [...draft.purposes, purpose.key] : draft.purposes.filter((key) => key !== purpose.key) })} />
                {purpose.label}
              </label>
            ))}
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <FormField id="policy-min-recipients" label="At least this many recipients" help="An unknown count counts as a match.">
              <Input aria-label="At least this many recipients" inputMode="numeric" value={draft.minRecipients} onChange={(event) => setDraft({ ...draft, minRecipients: event.target.value.replace(/[^0-9]/g, "") })} />
            </FormField>
            <FormField id="policy-min-budget" label="A budget of at least (credits)">
              <Input aria-label="A budget of at least (credits)" inputMode="numeric" value={draft.minBudgetCredits} onChange={(event) => setDraft({ ...draft, minBudgetCredits: event.target.value.replace(/[^0-9]/g, "") })} />
            </FormField>
          </div>
          <label className="inline-flex items-center gap-2 text-sm">
            <Checkbox checked={draft.recurringOnly} onCheckedChange={(checked) => setDraft({ ...draft, recurringOnly: checked === true })} />
            Only repeating campaigns
          </label>
        </fieldset>
        <fieldset className="space-y-3">
          <legend className="text-sm font-medium">Who approves</legend>
          {draft.levels.map((rule, index) => (
            <div key={index} className="space-y-2 rounded-lg border p-3">
              <label htmlFor={`policy-level-${index}`} className="text-xs font-medium">{draft.levels.length > 1 ? `Level ${index + 1}` : "Approver"}</label>
              <OptionSelect id={`policy-level-${index}`} value={rule.kind} onValueChange={(next) => setLevel(index, next === "ROLES" ? { kind: "ROLES", roleIds: [] } : next === "USERS" ? { kind: "USERS", userIds: [] } : { kind: "ANY_APPROVER" })}
                options={[{ value: "ANY_APPROVER", label: "Anyone with \"Email campaigns: Approve\"" }, { value: "ROLES", label: "People in these roles" }, { value: "USERS", label: "These people" }]} />
              {rule.kind !== "ANY_APPROVER" ? (
                <fieldset className="max-h-40 space-y-1 overflow-y-auto">
                  <legend className="sr-only">{rule.kind === "ROLES" ? "Roles" : "People"}</legend>
                  {(rule.kind === "ROLES" ? roles : users).map((item) => {
                    const ids = rule.kind === "ROLES" ? rule.roleIds : rule.userIds;
                    const checked = ids.includes(item.id);
                    const next = (on: boolean) => (on ? [...ids, item.id] : ids.filter((id) => id !== item.id));
                    return (
                      <label key={item.id} className="flex items-center gap-2 text-sm">
                        <Checkbox checked={checked} onCheckedChange={(on) => setLevel(index, rule.kind === "ROLES" ? { kind: "ROLES", roleIds: next(on === true) } : { kind: "USERS", userIds: next(on === true) })} />
                        {item.name}
                      </label>
                    );
                  })}
                </fieldset>
              ) : null}
            </div>
          ))}
          <div className="flex gap-2">
            {draft.levels.length < 2 ? <Button type="button" size="sm" variant="outline" onClick={() => setDraft({ ...draft, levels: [...draft.levels, { kind: "ANY_APPROVER" }] })}>Add a second level</Button> : null}
            {draft.levels.length > 1 ? <Button type="button" size="sm" variant="ghost" onClick={() => setDraft({ ...draft, levels: draft.levels.slice(0, 1) })}>Remove the second level</Button> : null}
          </div>
          <p className="text-xs text-muted-foreground">Nobody approves a campaign they created or submitted, and one person can&apos;t approve both levels.</p>
        </fieldset>
        <FormField id="policy-priority" label="Priority (0–1000, lower first)" help="When several rules match, the one with more levels wins, then the lower priority number.">
          <Input aria-label="Priority (0–1000, lower first)" inputMode="numeric" value={draft.priority} onChange={(event) => setDraft({ ...draft, priority: event.target.value.replace(/[^0-9]/g, "") })} />
        </FormField>
        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
      </div>
    </StandardDialog>
  );
}

export function PolicyList({ policies, roles, users, onEdit, onToggle, onArchive }: {
  policies: PolicyView[];
  roles: Named[];
  users: Named[];
  onEdit: (policy: PolicyView) => void;
  onToggle: (policy: PolicyView, enabled: boolean) => void;
  onArchive: (policy: PolicyView) => void;
}) {
  return (
    <ul className="divide-y border-y" aria-label="Approval rules">
      {policies.map((policy) => (
        <li key={policy.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-1.5" data-policy={policy.id}>
          <div className="min-w-0 flex-1 basis-64">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium">{policy.name}</span>
              {policy.archivedAt ? <StatusBadge tone="neutral" label="Removed" /> : policy.enabled ? <StatusBadge tone="success" label="On" /> : <StatusBadge tone="neutral" label="Off" />}
            </div>
            <p className="text-xs text-muted-foreground">{conditionsText(policy)}. {levelsText(policy, roles, users)}.</p>
          </div>
          {!policy.archivedAt ? (
            <div className="flex flex-wrap items-center gap-2">
              <Switch checked={policy.enabled} onCheckedChange={(checked) => onToggle(policy, checked)} aria-label={`${policy.name}: turned ${policy.enabled ? "on" : "off"}`} />
              <Button type="button" size="xs" variant="outline" onClick={() => onEdit(policy)} aria-label={`Edit ${policy.name}`}>Edit</Button>
              <Button type="button" size="xs" variant="ghost" onClick={() => onArchive(policy)} aria-label={`Remove ${policy.name}`}>Remove</Button>
            </div>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

export function ApprovalPoliciesManager() {
  const confirm = useConfirm();
  const [policies, setPolicies] = useState<PolicyView[] | null>(null);
  const [roles, setRoles] = useState<Named[]>([]);
  const [users, setUsers] = useState<Named[]>([]);
  const [failed, setFailed] = useState(false);
  const [editing, setEditing] = useState<{ policy: PolicyView | null } | null>(null);
  const load = useCallback(async () => {
    setFailed(false);
    try {
      setPolicies((await apiFetch<{ policies: PolicyView[] }>("/communications/approval-policies")).policies);
    } catch {
      setFailed(true);
    }
  }, []);
  useEffect(() => {
    void load();
    apiFetch<Array<{ id: string; name: string }>>("/roles").then((rows) => setRoles((Array.isArray(rows) ? rows : []).map((row) => ({ id: row.id, name: row.name })))).catch(() => undefined);
    apiFetch<Array<{ id: string; name?: string | null; email?: string | null; isActive?: boolean }>>("/users").then((rows) => setUsers((Array.isArray(rows) ? rows : []).filter((row) => row.isActive !== false).map((row) => ({ id: row.id, name: row.name || row.email || "User" })))).catch(() => undefined);
  }, [load]);

  const toggle = async (policy: PolicyView, enabled: boolean) => {
    try {
      await apiFetch(`/communications/approval-policies/${encodeURIComponent(policy.id)}`, { method: "PATCH", body: JSON.stringify({ expectedVersion: policy.version, enabled }) });
      toast.success(enabled ? `"${policy.name}" is on` : `"${policy.name}" is off`);
      await load();
    } catch (caught) {
      toast.error((caught as Error)?.message || "The rule couldn't be changed.");
      await load();
    }
  };
  const archive = async (policy: PolicyView) => {
    const ok = await confirm({ title: `Remove "${policy.name}"?`, description: "Campaigns already waiting for review keep the rule they were checked against. The rule is kept in the history.", confirmLabel: "Remove", destructive: true });
    if (!ok) return;
    try {
      await apiFetch(`/communications/approval-policies/${encodeURIComponent(policy.id)}`, { method: "DELETE", body: JSON.stringify({ expectedVersion: policy.version }) });
      toast.success("Rule removed");
      await load();
    } catch (caught) {
      toast.error((caught as Error)?.message || "The rule couldn't be removed.");
    }
  };

  if (failed) return <ErrorState title="Approval rules couldn't be loaded" onRetry={load} />;
  if (!policies) return <FormSkeleton rows={2} />;
  const live = policies.filter((policy) => !policy.archivedAt);
  const removed = policies.filter((policy) => policy.archivedAt);
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">{live.some((policy) => policy.enabled) ? "Campaigns that match a rule that's on go for review." : "No rule is on: submitted campaigns are approved without review."}</p>
        {live.length ? <Button type="button" size="sm" onClick={() => setEditing({ policy: null })}><Plus className="size-4" aria-hidden />New rule</Button> : null}
      </div>
      {live.length ? <PolicyList policies={live} roles={roles} users={users} onEdit={(policy) => setEditing({ policy })} onToggle={toggle} onArchive={archive} />
        : <EmptyState variant="inline" icon={<Stamp />} title="No approval rules" description="Add one to send some campaigns for review, for example those with more than 10,000 recipients." action={<Button type="button" onClick={() => setEditing({ policy: null })}><Plus className="size-4" aria-hidden />New rule</Button>} />}
      {removed.length ? (
        <details className="text-sm">
          <summary className="cursor-pointer text-muted-foreground">Removed rules ({removed.length})</summary>
          <div className="mt-2"><PolicyList policies={removed} roles={roles} users={users} onEdit={() => undefined} onToggle={() => undefined} onArchive={() => undefined} /></div>
        </details>
      ) : null}
      <PolicyDialog open={!!editing} policy={editing?.policy ?? null} roles={roles} users={users} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); void load(); }} />
    </div>
  );
}
