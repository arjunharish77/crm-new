"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { getDisplaySettings } from "@/lib/date-format";
import { Section } from "@/components/common/section";
import { ErrorSummary, FormField } from "@/components/common/form-field";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { AudiencePicker } from "@/components/communications/campaigns/audience-picker";
import { OptionSelect } from "@/components/communications/shared/option-select";
import { codesText } from "@/lib/communication-copy/codes";
import { ScheduleEditor, scheduleDraftFrom, schedulePayload, type ScheduleDraft } from "@/components/communications/campaigns/schedule-editor";
import { AbTestEditor, type Option } from "@/components/communications/campaigns/ab-test-editor";
import { EstimatePanel } from "@/components/communications/campaigns/estimate-panel";
import { CampaignStatusBadge } from "@/components/communications/campaigns/campaign-list";
import {
  CAMPAIGNS_PATH, UTM_KEYS, VALIDATION_TEXT, apiProblem,
  type AbTestView, type CampaignAudience, type CampaignView, type ComposerFieldId,
} from "@/components/communications/campaigns/types";
import { ApprovedTemplatePreview } from "@/components/communications/campaigns/approved-template-preview";
import type { ApprovedTemplateVersionView } from "@/components/communications/templates/builder/types";

// Communications P3 WP-3O: the email campaign composer (WP-3A drafts). Template version and sender (or
// the routing rules / default when none is picked, WP-G/3J), audience with preview (WP-3D), schedule
// (WP-3E), tracking and UTM (WP-3C/3L, Q7: on by default for marketing), budget and recipient caps,
// A/B (WP-3I), the dry run (WP-3G) and submit or request review (WP-3H; no review by default, Q4).
// Errors are shown at their field from the APIs' stable codes, with a summary that takes focus.
// WP-3O follow-up: the template picker lists APPROVED versions of active email templates from the
// read-only /templates/approved API (open to the Manage right, not only admins), with a preview.
// UI audit 2026-12-16: CA-01 send blockers in words, CA-05 plain labels, CA-06 short budget help, CA-07
// friendly UTM labels, CA-11 the shared Select and RadioGroup (no native controls).

const UTM_LABELS: Record<(typeof UTM_KEYS)[number], string> = { utm_source: "Source", utm_medium: "Medium", utm_campaign: "Campaign", utm_term: "Term", utm_content: "Content" };

/** The picker's options; a version the campaign already uses but that isn't listed stays selectable. */
export function templatePickerOptions(templates: readonly ApprovedTemplateVersionView[] | null, inUse: ReadonlyArray<string | null | undefined>): Option[] {
  const options: Option[] = (templates ?? []).map((template) => ({
    id: template.id,
    label: `${template.name} · v${template.version}${template.locale && template.locale !== "en" ? ` · ${template.locale}` : ""}${template.sendBlockers?.length ? " · not ready" : ""}`,
  }));
  if (templates === null) return options;
  const listed = new Set(options.map((option) => option.id));
  for (const id of new Set(inUse.filter((value): value is string => !!value))) {
    if (!listed.has(id)) options.push({ id, label: "Current choice (not an approved version)" });
  }
  return options;
}

export type ComposerDraft = {
  name: string;
  description: string;
  subject: string;
  body: string;
  templateId: string | null;
  senderIdentityId: string | null;
  audience: CampaignAudience | null;
  audiencePolicy: "SNAPSHOT" | "DYNAMIC";
  maxRecipients: string;
  budgetCredits: string;
  trackingMode: "ON" | "OFF";
  utm: Record<string, string>;
  abTest: AbTestView | null;
  schedule: ScheduleDraft;
};

const EDITABLE: CampaignView["status"][] = ["DRAFT", "PENDING_APPROVAL", "APPROVED", "SCHEDULED", "REJECTED"];

export function composerDraftFrom(campaign: CampaignView | null, workspaceTimeZone: string, today: string): ComposerDraft {
  return {
    name: campaign?.name ?? "",
    description: campaign?.description ?? "",
    subject: campaign?.subject ?? "",
    body: campaign?.body ?? "",
    templateId: campaign?.templateId ?? null,
    senderIdentityId: campaign?.senderIdentityId ?? null,
    audience: campaign?.audience ?? null,
    audiencePolicy: campaign?.audiencePolicy ?? "SNAPSHOT",
    maxRecipients: campaign?.maxRecipients ? String(campaign.maxRecipients) : "",
    budgetCredits: campaign?.budgetCredits !== null && campaign?.budgetCredits !== undefined ? String(campaign.budgetCredits) : "",
    trackingMode: campaign?.trackingMode ?? "ON",
    utm: { ...(campaign?.utmDefaults ?? {}) },
    abTest: campaign?.abTest ?? null,
    schedule: scheduleDraftFrom(campaign, workspaceTimeZone, today),
  };
}

function audienceReady(audience: CampaignAudience | null): audience is CampaignAudience {
  if (!audience) return false;
  if (audience.type === "LEAD_LIST") return !!audience.leadListId;
  if (audience.type === "SAVED_VIEW") return !!audience.savedViewId;
  return true;
}

const wholeNumber = (value: string) => {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  return Number.isInteger(n) && n >= 0 ? n : Number.NaN;
};

/** The PATCH/POST body (strict on the server: only known fields, nothing the server owns). */
export function composerPayload(draft: ComposerDraft) {
  const utmDefaults = Object.fromEntries(Object.entries(draft.utm).map(([key, value]) => [key, value.trim()]).filter(([key, value]) => (UTM_KEYS as readonly string[]).includes(key) && value));
  const abTest = draft.abTest ? { ...draft.abTest, variants: draft.abTest.variants.map((variant) => ({ ...variant, subject: variant.subject.trim() || draft.subject.trim() })) } : null;
  return {
    name: draft.name.trim(),
    description: draft.description.trim() || null,
    subject: draft.subject.trim() || null,
    body: draft.body,
    templateId: draft.templateId,
    senderIdentityId: draft.senderIdentityId,
    audience: audienceReady(draft.audience) ? draft.audience : null,
    audiencePolicy: draft.schedule.mode === "RECURRING" ? "DYNAMIC" as const : draft.audiencePolicy,
    maxRecipients: wholeNumber(draft.maxRecipients) || null,
    budgetCredits: wholeNumber(draft.budgetCredits),
    trackingMode: draft.trackingMode,
    utmDefaults,
    abTest,
    ...schedulePayload(draft.schedule),
  };
}

/** Client checks that mirror the server's (the server still decides). */
export function composerClientErrors(draft: ComposerDraft): Partial<Record<ComposerFieldId, string>> {
  const errors: Partial<Record<ComposerFieldId, string>> = {};
  if (!draft.name.trim()) errors["campaign-name"] = VALIDATION_TEXT.NAME_REQUIRED.message;
  if (Number.isNaN(wholeNumber(draft.maxRecipients)) || wholeNumber(draft.maxRecipients) === 0) errors["campaign-max-recipients"] = "Enter a whole number of at least 1, or leave it empty.";
  if (Number.isNaN(wholeNumber(draft.budgetCredits))) errors["campaign-budget"] = "Enter a whole number of credits, or leave it empty.";
  if (draft.schedule.mode === "ONE_TIME" && (!draft.schedule.date || !draft.schedule.time)) errors["campaign-schedule"] = "Choose a date and a time.";
  return errors;
}

/** INVALID_INPUT names the first bad field path; this is the composer field that holds it. */
export function fieldForInputPath(path: string | null | undefined): ComposerFieldId | null {
  if (!path) return null;
  const head = path.split(".")[0];
  const map: Record<string, ComposerFieldId> = {
    name: "campaign-name", subject: "campaign-subject", body: "campaign-template", templateId: "campaign-template", senderIdentityId: "campaign-sender",
    audience: "campaign-audience", audiencePolicy: "campaign-audience", maxRecipients: "campaign-max-recipients", budgetCredits: "campaign-budget",
    scheduledAt: "campaign-schedule", scheduleTimezone: "campaign-timezone", recurrence: "campaign-schedule", missedRunPolicy: "campaign-late-send",
    quietHours: "campaign-quiet-hours", trackingMode: "campaign-tracking", utmDefaults: "campaign-utm", abTest: "campaign-ab",
  };
  return map[head] ?? null;
}

const FIELD_LABELS: Partial<Record<ComposerFieldId, string>> = { "campaign-name": "Name", "campaign-subject": "Subject", "campaign-audience": "Audience", "campaign-schedule": "Schedule", "campaign-ab": "A/B test" };

export function CampaignComposer({ campaign, onSaved }: { campaign: CampaignView | null; onSaved?: (campaign: CampaignView) => void }) {
  const router = useRouter();
  const workspaceTimeZone = getDisplaySettings().timezone;
  const today = useMemo(() => new Intl.DateTimeFormat("en-CA", { timeZone: workspaceTimeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date()), [workspaceTimeZone]);
  const [current, setCurrent] = useState<CampaignView | null>(campaign);
  const [draft, setDraft] = useState<ComposerDraft>(() => composerDraftFrom(campaign, workspaceTimeZone, today));
  const [dirty, setDirty] = useState(false);
  const [errors, setErrors] = useState<Partial<Record<ComposerFieldId, string>>>({});
  const [banner, setBanner] = useState<{ kind: "error" | "conflict"; message: string } | null>(null);
  const [busy, setBusy] = useState<"save" | "submit" | null>(null);
  const [requestReview, setRequestReview] = useState(false);
  const [templates, setTemplates] = useState<ApprovedTemplateVersionView[] | null>(null);
  const [templatesForbidden, setTemplatesForbidden] = useState(false);
  const [showPreview, setShowPreview] = useState(false);
  const [senders, setSenders] = useState<Option[] | null>(null);

  useEffect(() => {
    apiFetch<ApprovedTemplateVersionView[]>("/communications/templates/approved")
      .then((rows) => setTemplates(Array.isArray(rows) ? rows : []))
      .catch((error) => { setTemplates([]); if ((error as { status?: number })?.status === 403) setTemplatesForbidden(true); });
    apiFetch<{ senders: Array<{ id: string; name: string; address: string; kind: string }> }>("/communications/email-senders/available?category=MARKETING")
      .then((data) => setSenders((data?.senders ?? []).map((sender) => ({ id: sender.id, label: `${sender.name} <${sender.address}>${sender.kind === "PERSONAL" ? " (personal)" : ""}` }))))
      .catch(() => setSenders([]));
  }, []);

  const variantTemplateKey = (draft.abTest?.variants ?? []).map((variant) => variant.templateId ?? "").join(",");
  const templateOptions: Option[] = useMemo(
    () => templatePickerOptions(templates, [draft.templateId, ...variantTemplateKey.split(",")]),
    [templates, draft.templateId, variantTemplateKey],
  );
  const selectedTemplate = templates?.find((template) => template.id === draft.templateId) ?? null;
  const selectedUnlisted = !!draft.templateId && templates !== null && !selectedTemplate;
  const status = current?.status ?? "DRAFT";
  const editable = EDITABLE.includes(status);
  const resetsApproval = !!current && current.status !== "DRAFT" && editable;

  const update = (patch: Partial<ComposerDraft>) => {
    setDraft((value) => ({ ...value, ...patch }));
    setDirty(true);
    const cleared = Object.keys(patch);
    if (cleared.length) setErrors((value) => {
      const next = { ...value };
      if (patch.name !== undefined) delete next["campaign-name"];
      if (patch.subject !== undefined) delete next["campaign-subject"];
      if (patch.audience !== undefined) delete next["campaign-audience"];
      if (patch.schedule !== undefined) { delete next["campaign-schedule"]; delete next["campaign-timezone"]; delete next["campaign-late-send"]; delete next["campaign-quiet-hours"]; }
      if (patch.abTest !== undefined) delete next["campaign-ab"];
      if (patch.maxRecipients !== undefined) delete next["campaign-max-recipients"];
      if (patch.budgetCredits !== undefined) delete next["campaign-budget"];
      if (patch.templateId !== undefined || patch.body !== undefined) delete next["campaign-template"];
      if (patch.senderIdentityId !== undefined) delete next["campaign-sender"];
      return next;
    });
  };

  const showProblem = (error: unknown, fallback: string) => {
    const problem = apiProblem(error, fallback);
    if (problem.code === "CAMPAIGN_VERSION_CONFLICT") {
      setBanner({ kind: "conflict", message: "This campaign changed since you opened it (someone else, or the scheduler moving to the next send). Reload it to continue; your unsaved changes will be lost." });
      return;
    }
    const next: Partial<Record<ComposerFieldId, string>> = {};
    for (const item of problem.errors) if (item.field && !next[item.field]) next[item.field] = item.message;
    if (problem.code === "INVALID_INPUT") {
      const field = fieldForInputPath((error as { body?: { field?: string } })?.body?.field);
      if (field) next[field] = "This value isn't valid.";
    }
    const unplaced = problem.errors.filter((item) => !item.field).map((item) => item.message);
    setErrors(next);
    setBanner(Object.keys(next).length && !unplaced.length ? null : { kind: "error", message: unplaced.length ? unplaced.join(" ") : problem.message });
  };

  const save = async (): Promise<CampaignView | null> => {
    const local = composerClientErrors(draft);
    if (Object.keys(local).length) { setErrors(local); return null; }
    setBanner(null);
    const payload = composerPayload(draft);
    if (!current) {
      const created = await apiFetch<{ campaign: CampaignView }>("/communications/campaigns", { method: "POST", body: JSON.stringify(payload) });
      setCurrent(created.campaign);
      setDirty(false);
      return created.campaign;
    }
    const result = await apiFetch<{ campaign: CampaignView; approvalReset?: boolean }>(`/communications/campaigns/${encodeURIComponent(current.id)}`, {
      method: "PATCH", body: JSON.stringify({ ...payload, expectedLockVersion: current.lockVersion }),
    });
    if (result.approvalReset) toast.message("The campaign is back to draft: its approval was dropped. Submit it again.");
    setCurrent(result.campaign);
    setDirty(false);
    onSaved?.(result.campaign);
    return result.campaign;
  };

  const onSave = async () => {
    setBusy("save");
    try {
      const saved = await save();
      if (saved) {
        toast.success("Draft saved");
        if (!campaign) router.replace(`${CAMPAIGNS_PATH}/${encodeURIComponent(saved.id)}/edit`);
      }
    } catch (error) {
      showProblem(error, "The campaign couldn't be saved.");
    } finally {
      setBusy(null);
    }
  };

  const onSubmit = async () => {
    setBusy("submit");
    try {
      const saved = dirty || !current ? await save() : current;
      if (!saved) return;
      if (saved.status !== "DRAFT") {
        setBanner({ kind: "error", message: "Only a draft can be submitted. Change something to send it back to draft, or use the campaign page to schedule or send it." });
        return;
      }
      const result = await apiFetch<{ campaign: CampaignView; audience?: { recordCount: number | null } }>(`/communications/campaigns/${encodeURIComponent(saved.id)}/transitions`, {
        method: "POST", body: JSON.stringify({ action: "submit", expectedLockVersion: saved.lockVersion, ...(requestReview ? { requestApproval: true } : {}) }),
      });
      toast.success(result.campaign.status === "PENDING_APPROVAL" ? "Submitted for review" : "Submitted and approved: schedule it or send it from the campaign page");
      router.push(`${CAMPAIGNS_PATH}/${encodeURIComponent(saved.id)}`);
    } catch (error) {
      showProblem(error, "The campaign couldn't be submitted.");
    } finally {
      setBusy(null);
    }
  };

  const summary = Object.entries(errors).map(([fieldId, message]) => ({ fieldId, message: `${FIELD_LABELS[fieldId as ComposerFieldId] ? `${FIELD_LABELS[fieldId as ComposerFieldId]}: ` : ""}${message}` }));
  const disabled = !editable || busy !== null;
  const trackingOn = draft.trackingMode === "ON";

  return (
    <div className="min-w-0 space-y-4" data-campaign-composer>
      {current ? <div className="flex flex-wrap items-center gap-2 text-sm"><CampaignStatusBadge status={status} />{resetsApproval ? <span className="text-muted-foreground">Saving a change sends this campaign back to draft and drops its approval.</span> : null}{!editable ? <span className="text-muted-foreground">This campaign can&apos;t be changed in its current state.</span> : null}</div> : null}
      <ErrorSummary errors={summary} title="Fix these before continuing" />
      {banner ? (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-status-danger bg-status-danger/40 px-3 py-2 text-sm">
          <span>{banner.message}</span>
          {banner.kind === "conflict" && current ? <Button type="button" size="sm" variant="outline" onClick={() => window.location.reload()}>Reload</Button> : null}
        </div>
      ) : null}

      <Section title="Campaign" layout="split" description="A name for your team; recipients never see it.">
        <FormField id="campaign-name" label="Name" required error={errors["campaign-name"]}>
          <Input value={draft.name} maxLength={200} disabled={disabled} onChange={(event) => update({ name: event.target.value })} />
        </FormField>
        <FormField id="campaign-description" label="Notes (optional)">
          <Textarea value={draft.description} maxLength={2000} rows={2} disabled={disabled} onChange={(event) => update({ description: event.target.value })} />
        </FormField>
      </Section>

      <Section title="Content and sender" layout="split" description="Pick a template version, or write a plain email. The sender must be allowed for marketing email.">
        <FormField id="campaign-subject" label="Subject" required error={errors["campaign-subject"]} help={selectedTemplate?.subject ? `The template's subject is "${selectedTemplate.subject}".` : undefined}>
          <Input value={draft.subject} maxLength={998} disabled={disabled} onChange={(event) => update({ subject: event.target.value })} />
        </FormField>
        <FormField id="campaign-template" label="Template version" error={errors["campaign-template"]}
          help={templatesForbidden
            ? "You need the \"Email campaigns: Manage\" right to list templates. Write the email below."
            : selectedUnlisted
              ? "This campaign uses a version that isn't approved, or whose template was archived. Pick an approved version, or write the email below."
              : selectedTemplate?.sendBlockers?.length
                ? `Not ready to send: ${codesText(selectedTemplate.sendBlockers).join("; ")}. Ask a workspace admin to fix it in Templates.`
                : "Approved versions of active email templates. A new version appears here once an admin approves it."}>
          <OptionSelect id="campaign-template" value={draft.templateId ?? ""} disabled={disabled || templates === null} onValueChange={(next) => update({ templateId: next || null })}
            emptyLabel={templates === null ? "Loading…" : "No template: write the email below"}
            options={templateOptions.map((option) => ({ value: option.id, label: option.label }))} />
        </FormField>
        {!draft.templateId ? (
          <FormField id="campaign-body" label="Email text" help="Plain text. Variables must be declared in a template; use a template for personalised email.">
            <Textarea value={draft.body} rows={6} maxLength={100000} disabled={disabled} onChange={(event) => update({ body: event.target.value })} />
          </FormField>
        ) : (
          <div className="space-y-2">
            <p className="flex flex-wrap gap-3 text-xs">
              {selectedTemplate ? (
                <button type="button" className="underline underline-offset-2" aria-expanded={showPreview} onClick={() => setShowPreview((value) => !value)}>
                  {showPreview ? "Hide the preview" : "Preview this version"}
                </button>
              ) : null}
              <Link className="underline underline-offset-2" href={`/dashboard/communications/templates/${encodeURIComponent(draft.templateId)}`}>View template</Link>
            </p>
            {showPreview && selectedTemplate ? <ApprovedTemplatePreview templateId={selectedTemplate.id} /> : null}
          </div>
        )}
        <FormField id="campaign-sender" label="Sender" error={errors["campaign-sender"]}
          help={<>No pick: the workspace&apos;s routing rules, then the default marketing sender, choose it when the campaign sends. <Link className="underline underline-offset-2" href="/dashboard/settings/messaging/email-routing">Email routing rules</Link></>}>
          <OptionSelect id="campaign-sender" value={draft.senderIdentityId ?? ""} disabled={disabled || senders === null} onValueChange={(next) => update({ senderIdentityId: next || null })}
            emptyLabel={senders === null ? "Loading…" : "Automatic (routing rules, then the default sender)"}
            options={(senders ?? []).map((sender) => ({ value: sender.id, label: sender.label }))} />
        </FormField>
      </Section>

      <Section title="Audience" layout="split" description="Who receives it, how it is counted, and the caps.">
        <AudiencePicker id="campaign-audience" value={draft.audience} onChange={(audience) => update({ audience })} error={errors["campaign-audience"]} disabled={disabled}
          previewContext={{ templateIds: [draft.templateId, ...(draft.abTest?.variants ?? []).map((variant) => variant.templateId)].filter((value): value is string => !!value), subject: draft.subject, body: draft.templateId ? "" : draft.body }} />
        <fieldset className="space-y-2">
          <legend className="text-sm font-medium">Audience at send time</legend>
          {draft.schedule.mode === "RECURRING" ? (
            <p className="text-xs text-muted-foreground">A repeating campaign always uses the live audience at each send, within the recipient cap.</p>
          ) : (
            <RadioGroup aria-label="Audience at send time" className="gap-1 text-sm" value={draft.audiencePolicy} disabled={disabled} onValueChange={(next) => update({ audiencePolicy: next === "DYNAMIC" ? "DYNAMIC" : "SNAPSHOT" })}>
              <div className="flex items-start gap-2"><RadioGroupItem id="campaign-audience-policy-snapshot" value="SNAPSHOT" className="mt-0.5" /><Label htmlFor="campaign-audience-policy-snapshot" className="font-normal">Fixed: the people in the audience when it&apos;s approved</Label></div>
              <div className="flex items-start gap-2"><RadioGroupItem id="campaign-audience-policy-dynamic" value="DYNAMIC" className="mt-0.5" /><Label htmlFor="campaign-audience-policy-dynamic" className="font-normal">Live: whoever matches when it sends (needs a recipient cap)</Label></div>
            </RadioGroup>
          )}
        </fieldset>
        <div className="grid gap-3 sm:grid-cols-2">
          <FormField id="campaign-max-recipients" label="Recipient cap" error={errors["campaign-max-recipients"]} help="Above it, the send is held for a new approval; it's never cut short.">
            <Input inputMode="numeric" value={draft.maxRecipients} disabled={disabled} onChange={(event) => update({ maxRecipients: event.target.value })} />
          </FormField>
          <FormField id="campaign-budget" label="Budget (credits per send)" error={errors["campaign-budget"]} help="The most credits one send may use. Sending stops when it's reached. Each repeat gets its own budget; resends and the A/B follow-up share the original send's.">
            <Input inputMode="numeric" value={draft.budgetCredits} disabled={disabled} onChange={(event) => update({ budgetCredits: event.target.value })} />
          </FormField>
        </div>
      </Section>

      <Section title="Schedule" layout="split" description="Send once, or repeat. A campaign can also be sent by hand after approval.">
        <ScheduleEditor id="campaign-schedule" draft={draft.schedule} onChange={(schedule) => update({ schedule })} workspaceTimeZone={workspaceTimeZone} disabled={disabled}
          error={errors["campaign-schedule"] ?? errors["campaign-timezone"] ?? errors["campaign-late-send"] ?? errors["campaign-quiet-hours"]} />
      </Section>

      <Section title="Tracking" layout="split" description="Open and click tracking for this campaign. Opens are estimates; unsubscribe links are never tracked.">
        <div className="space-y-1.5" id="campaign-tracking">
          <label className="inline-flex items-start gap-2 text-sm">
            <Checkbox checked={trackingOn} disabled={disabled} onCheckedChange={(checked) => update({ trackingMode: checked === true ? "ON" : "OFF" })} aria-describedby="campaign-tracking-help" />
            <span>Track opens and clicks</span>
          </label>
          <p id="campaign-tracking-help" className="text-xs text-muted-foreground">On by default for marketing. Needed for resends to people who didn&apos;t open, and for comparing opens or clicks in an A/B test.</p>
          {errors["campaign-tracking"] ? <p className="text-xs text-destructive">{errors["campaign-tracking"]}</p> : null}
        </div>
        <fieldset className="space-y-2" id="campaign-utm" aria-describedby="campaign-utm-help">
          <legend className="text-sm font-medium">UTM tags (optional)</legend>
          <p id="campaign-utm-help" className="text-xs text-muted-foreground">Added to the links in the email so your web analytics can tell where visits came from.</p>
          <div className="grid gap-2 sm:grid-cols-2">
            {UTM_KEYS.map((key) => (
              <div key={key} className="space-y-1">
                <label htmlFor={`campaign-${key}`} className="text-xs">{UTM_LABELS[key]} <span className="font-mono text-muted-foreground">({key})</span></label>
                <Input id={`campaign-${key}`} value={draft.utm[key] ?? ""} maxLength={200} disabled={disabled} onChange={(event) => update({ utm: { ...draft.utm, [key]: event.target.value } })} />
              </div>
            ))}
          </div>
          {errors["campaign-utm"] ? <p className="text-xs text-destructive">{errors["campaign-utm"]}</p> : null}
        </fieldset>
      </Section>

      <Section title="A/B test" layout="split" description="Optional. You choose which version the rest get, after looking at the results.">
        <AbTestEditor id="campaign-ab" value={draft.abTest} onChange={(abTest) => update({ abTest: abTest && !draft.abTest ? { ...abTest, variants: abTest.variants.map((variant) => ({ ...variant, subject: variant.subject || draft.subject })) } : abTest })}
          templates={templateOptions} senders={senders ?? []} trackingOn={trackingOn} recurring={draft.schedule.mode === "RECURRING"} error={errors["campaign-ab"]} disabled={disabled} />
      </Section>

      <Section title="Dry run and cost" layout="split" description="Eligible recipients, credits and whether your balance covers them.">
        <EstimatePanel campaignId={current?.id ?? null} dirty={dirty} />
      </Section>

      <div className="sticky bottom-0 z-10 flex flex-wrap items-center justify-end gap-3 border-t bg-background/95 py-3 backdrop-blur">
        {editable ? (
          <label className="mr-auto inline-flex items-center gap-2 text-sm">
            <Checkbox checked={requestReview} onCheckedChange={(checked) => setRequestReview(checked === true)} disabled={busy !== null} />
            <span>Ask for a review before it can be sent</span>
          </label>
        ) : null}
        <Button type="button" variant="outline" onClick={onSave} isLoading={busy === "save"} disabled={!editable || busy !== null}>Save draft</Button>
        <Button type="button" onClick={onSubmit} isLoading={busy === "submit"} disabled={!editable || busy !== null}>{requestReview ? "Submit for review" : "Submit"}</Button>
      </div>
    </div>
  );
}
