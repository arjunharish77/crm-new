"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime, getDisplaySettings } from "@/lib/date-format";
import { useUnsavedChangesGuard } from "@/hooks/use-unsaved-changes-guard";
import { useConfirm } from "@/components/common/dialogs-provider";
import { StandardDialog } from "@/components/common/standard-dialog";
import { CheckCircle2, ChevronDown, ChevronRight, Circle } from "lucide-react";
import { Section } from "@/components/common/section";
import { ErrorSummary, FormField } from "@/components/common/form-field";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { AUDIENCE_HELP, AudiencePicker, audienceTargetsEveryone } from "@/components/communications/campaigns/audience-picker";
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
import { templateBlockerSummary } from "@/lib/communication-copy/template-copy";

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

/** CA-15 (21 Dec 2026): the "ready to submit" checklist beside the composer. Pure, for tests. */
export type ChecklistItem = { key: "content" | "audience" | "schedule" | "cost"; label: string; done: boolean; detail: string; href: string };
export function composerChecklist(draft: ComposerDraft, options: { costChecked: boolean }): ChecklistItem[] {
  const content = !!draft.name.trim() && !!draft.subject.trim() && (!!draft.templateId || !!draft.body.trim());
  const audience = audienceReady(draft.audience);
  const schedule = draft.schedule.mode === "NONE" || draft.schedule.mode === "RECURRING" || (!!draft.schedule.date && !!draft.schedule.time);
  return [
    { key: "content", label: "Content", done: content, detail: content ? "Name, subject and email set" : "Add a name, a subject and a template or email text", href: "#composer-content" },
    { key: "audience", label: "Audience", done: audience, detail: audience ? (audienceTargetsEveryone(draft.audience) ? "Everyone you can see (no conditions)" : "Chosen") : "Choose who receives it", href: "#composer-audience" },
    { key: "schedule", label: "Schedule", done: schedule, detail: draft.schedule.mode === "NONE" ? "Send by hand after approval" : draft.schedule.mode === "RECURRING" ? "Repeats" : schedule ? "One send at a set time" : "Choose a date and a time", href: "#composer-schedule" },
    { key: "cost", label: "Recipients and cost checked", done: options.costChecked, detail: options.costChecked ? "Checked on the saved draft" : "Optional: check before submitting", href: "#composer-cost" },
  ];
}

/** CA-12: the submit button says what happens next. */
export function submitLabel(draft: ComposerDraft, requestReview: boolean): string {
  if (requestReview) return "Submit for review";
  if (draft.schedule.mode === "ONE_TIME") return "Submit, then schedule";
  if (draft.schedule.mode === "RECURRING") return "Submit, then start the schedule";
  return "Submit";
}

/** CA-13: the subject a template choice fills in (only when the subject is empty or still the old template's). */
export function subjectAfterTemplateChange(currentSubject: string, previousTemplateSubject: string | null | undefined, nextTemplateSubject: string | null | undefined): string | null {
  if (!nextTemplateSubject) return null;
  const subject = currentSubject.trim();
  if (!subject || (!!previousTemplateSubject && subject === previousTemplateSubject.trim())) return nextTemplateSubject;
  return null;
}

/**
 * CA-15: an optional part of the form, collapsed until opened (or while it holds values or errors).
 * Collapsed, it is one line: the title, what is set now, and "Show" (UI review 23 Dec 2026, L14).
 */
function OptionalSection({ id, title, description, open, onToggle, summary, className, children }: { id: string; title: string; description: string; open: boolean; onToggle: () => void; summary: string; className?: string; children: React.ReactNode }) {
  return (
    <Section id={id} title={title} description={open ? description : summary} className={className}
      actions={<Button type="button" size="xs" variant="ghost" aria-expanded={open} aria-controls={open ? `${id}-body` : undefined} aria-label={`${open ? "Hide" : "Show"} ${title}`} onClick={onToggle}>{open ? <ChevronDown className="size-3.5" aria-hidden /> : <ChevronRight className="size-3.5" aria-hidden />}{open ? "Hide" : "Show"}</Button>}>
      {open ? <div id={`${id}-body`} className="space-y-3">{children}</div> : null}
    </Section>
  );
}

// Where a checklist link lands: below the app header, not under it.
const ANCHOR = "scroll-mt-[calc(var(--app-header-offset)+1rem)]";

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
  const confirm = useConfirm();
  // CA-12: after Submit, what happens next (schedule / send now / later, or "sent for approval").
  const [afterSubmit, setAfterSubmit] = useState<CampaignView | null>(null);
  const [afterBusy, setAfterBusy] = useState<"schedule" | "launch" | null>(null);
  // CA-15: optional parts start collapsed unless they hold something.
  const [open, setOpen] = useState(() => ({
    caps: !!draft.maxRecipients.trim() || !!draft.budgetCredits.trim() || draft.audiencePolicy === "DYNAMIC",
    tracking: draft.trackingMode !== "ON" || Object.values(draft.utm).some((value) => !!value?.trim()),
    ab: !!draft.abTest,
  }));
  const [costChecked, setCostChecked] = useState(false);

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
  // TB-19 (21 Dec 2026): leaving with unsaved changes asks first.
  useUnsavedChangesGuard(dirty && editable, "the changes to this campaign");

  const update = (patch: Partial<ComposerDraft>) => {
    setDraft((value) => ({ ...value, ...patch }));
    setDirty(true);
    setCostChecked(false);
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
    if (next["campaign-max-recipients"] || next["campaign-budget"]) setOpen((value) => ({ ...value, caps: true }));
    if (next["campaign-tracking"] || next["campaign-utm"]) setOpen((value) => ({ ...value, tracking: true }));
    if (next["campaign-ab"]) setOpen((value) => ({ ...value, ab: true }));
    setBanner(Object.keys(next).length && !unplaced.length ? null : { kind: "error", message: unplaced.length ? unplaced.join(" ") : problem.message });
  };

  const save = async (): Promise<CampaignView | null> => {
    const local = composerClientErrors(draft);
    if (Object.keys(local).length) {
      setErrors(local);
      if (local["campaign-max-recipients"] || local["campaign-budget"]) setOpen((value) => ({ ...value, caps: true }));
      return null;
    }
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

  // CA-14: the cost check saves first. A new campaign keeps this page (the address is updated in place)
  // so the result stays on screen.
  const ensureSaved = async (): Promise<string | null> => {
    try {
      const saved = await save();
      if (saved && !campaign) window.history.replaceState(null, "", `${CAMPAIGNS_PATH}/${encodeURIComponent(saved.id)}/edit`);
      return saved?.id ?? null;
    } catch (error) {
      showProblem(error, "The campaign couldn't be saved.");
      return null;
    }
  };

  const onSubmit = async () => {
    // CA-16: an audience filter without conditions goes to everyone the person can see.
    if (audienceTargetsEveryone(draft.audience) && !(await confirm({
      title: "Send to everyone you can see?",
      description: `The audience has no conditions, so this campaign goes to every ${draft.audience?.type === "OPPORTUNITY" ? "opportunity's lead" : "lead"} you can see (people who can't be emailed are still left out). Add a condition to narrow it, or submit anyway.`,
      confirmLabel: "Submit anyway",
      cancelLabel: "Go back",
    }))) return;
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
      setCurrent(result.campaign);
      setAfterSubmit(result.campaign);
    } catch (error) {
      showProblem(error, "The campaign couldn't be submitted.");
    } finally {
      setBusy(null);
    }
  };

  const openCampaign = (id: string) => { setAfterSubmit(null); router.push(`${CAMPAIGNS_PATH}/${encodeURIComponent(id)}`); };
  const afterSubmitAction = async (action: "schedule" | "launch") => {
    if (!afterSubmit) return;
    if (action === "launch" && !(await confirm({ title: "Send now?", description: "Every send check runs first (approval, reputation, credits).", confirmLabel: "Send now" }))) return;
    setAfterBusy(action);
    try {
      await apiFetch(`/communications/campaigns/${encodeURIComponent(afterSubmit.id)}/transitions`, { method: "POST", body: JSON.stringify({ action, expectedLockVersion: afterSubmit.lockVersion }) });
      toast.success(action === "launch" ? "Sending started" : afterSubmit.recurrence ? "The schedule is on" : "Scheduled");
    } catch (error) {
      const problem = apiProblem(error, action === "launch" ? "The campaign couldn't be sent." : "The campaign couldn't be scheduled.");
      toast.error(`${problem.errors.length ? problem.errors.map((item) => item.message).join(" ") : problem.message} You can try again from the campaign page.`);
    } finally {
      setAfterBusy(null);
      openCampaign(afterSubmit.id);
    }
  };
  const checklist = composerChecklist(draft, { costChecked: costChecked && !dirty });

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

      {/* UI review 23 Dec 2026, L14: the form uses the full width with short fields side by side, and the
          checklist stays in view: a column that follows the scroll on wide screens, one line above the
          form on narrower ones. */}
      <div className="min-w-0 xl:grid xl:grid-cols-[minmax(0,1fr)_220px] xl:items-start xl:gap-4">
      <aside aria-label="Ready to submit" className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-1 rounded-xl border bg-card px-3 py-2 text-sm xl:sticky xl:top-[calc(var(--app-header-offset)+1rem)] xl:col-start-2 xl:row-start-1 xl:mb-0 xl:block xl:space-y-2 xl:p-3">
        <p className="font-medium">Ready to submit</p>
        <ul className="flex flex-wrap gap-x-4 gap-y-1 xl:block xl:space-y-2">
          {checklist.map((item) => (
            <li key={item.key}>
              <a href={item.href} title={item.detail} className="flex items-start gap-1.5 rounded-md hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring xl:gap-2">
                {item.done ? <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-status-success-foreground" aria-hidden /> : <Circle className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />}
                <span className="min-w-0"><span className="block">{item.label}<span className="sr-only">{item.done ? ": done" : ": not done"}</span></span><span className="hidden text-xs text-muted-foreground xl:block">{item.detail}</span></span>
              </a>
            </li>
          ))}
        </ul>
      </aside>
      <div className="@container min-w-0 xl:col-start-1 xl:row-start-1">
      <Section id="composer-content" className={ANCHOR} title="Campaign" description="Pick a template version, or write a plain email. The sender must be allowed for marketing email. The name and notes are only for your team.">
        <div className="grid items-start gap-3 @2xl:grid-cols-2">
          <FormField id="campaign-name" label="Name" required error={errors["campaign-name"]}>
            <Input value={draft.name} maxLength={200} disabled={disabled} onChange={(event) => update({ name: event.target.value })} />
          </FormField>
          <FormField id="campaign-subject" label="Subject" required error={errors["campaign-subject"]} help={selectedTemplate?.subject ? (draft.subject.trim() === selectedTemplate.subject.trim() ? "Filled in from the template. Change it if you like." : `The template's subject is "${selectedTemplate.subject}".`) : undefined}>
            <Input value={draft.subject} maxLength={998} disabled={disabled} onChange={(event) => update({ subject: event.target.value })} />
          </FormField>
          <FormField id="campaign-template" label="Template version" error={errors["campaign-template"]}
            help={templatesForbidden
              ? "You need the \"Email campaigns: Manage\" right to list templates. Write the email below."
              : selectedUnlisted
                ? "This campaign uses a version that isn't approved, or whose template was archived. Pick an approved version, or write the email below."
                : selectedTemplate?.sendBlockers?.length
                  ? `Not ready to send: ${templateBlockerSummary(selectedTemplate.sendBlockers, selectedTemplate.approvalStatus).toLowerCase()}. Ask a workspace admin to fix it in Templates.`
                  : "Approved versions of active email templates. A new version appears here once an admin approves it."}>
            <OptionSelect id="campaign-template" value={draft.templateId ?? ""} disabled={disabled || templates === null} onValueChange={(next) => {
                const chosen = templates?.find((template) => template.id === next) ?? null;
                const subject = subjectAfterTemplateChange(draft.subject, selectedTemplate?.subject, chosen?.subject);
                update({ templateId: next || null, ...(subject !== null ? { subject } : {}) });
              }}
              emptyLabel={templates === null ? "Loading…" : "No template: write the email below"}
              options={templateOptions.map((option) => ({ value: option.id, label: option.label }))} />
          </FormField>
          <FormField id="campaign-sender" label="Sender" error={errors["campaign-sender"]}
            help={<>Automatic: the workspace&apos;s <Link className="underline underline-offset-2" href="/dashboard/settings/messaging/email-routing">email routing rules</Link>, then the default marketing sender, choose it when the campaign sends.</>}>
            <OptionSelect id="campaign-sender" value={draft.senderIdentityId ?? ""} disabled={disabled || senders === null} onValueChange={(next) => update({ senderIdentityId: next || null })}
              emptyLabel={senders === null ? "Loading…" : "Automatic (routing rules, then the default sender)"}
              options={(senders ?? []).map((sender) => ({ value: sender.id, label: sender.label }))} />
          </FormField>
        </div>
        <div className="grid items-start gap-3 @2xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
          {!draft.templateId ? (
            <FormField id="campaign-body" label="Email text" help="Plain text. Variables must be declared in a template; use a template for personalised email.">
              <Textarea value={draft.body} rows={3} maxLength={100000} disabled={disabled} className="max-h-80" onChange={(event) => update({ body: event.target.value })} />
            </FormField>
          ) : (
            <div className="min-w-0 space-y-2">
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
          <FormField id="campaign-description" label="Notes (optional)">
            <Textarea value={draft.description} maxLength={2000} rows={2} disabled={disabled} className="max-h-40" onChange={(event) => update({ description: event.target.value })} />
          </FormField>
        </div>
      </Section>

      <Section id="composer-audience" className={ANCHOR} title="Audience" description={AUDIENCE_HELP}>
        <AudiencePicker id="campaign-audience" helpHidden value={draft.audience} onChange={(audience) => update({ audience })} error={errors["campaign-audience"]} disabled={disabled}
          previewContext={{ templateIds: [draft.templateId, ...(draft.abTest?.variants ?? []).map((variant) => variant.templateId)].filter((value): value is string => !!value), subject: draft.subject, body: draft.templateId ? "" : draft.body }} />
        <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
          <fieldset className="space-y-1.5">
            <legend className="text-sm font-medium">Audience at send time</legend>
            {draft.schedule.mode === "RECURRING" ? (
              <p className="text-xs text-muted-foreground">A repeating campaign always uses the live audience at each send, within the recipient cap.</p>
            ) : (
              <RadioGroup aria-label="Audience at send time" className="flex flex-wrap gap-x-6 gap-y-1.5 text-sm" value={draft.audiencePolicy} disabled={disabled} onValueChange={(next) => update({ audiencePolicy: next === "DYNAMIC" ? "DYNAMIC" : "SNAPSHOT" })}>
                <div className="flex items-start gap-2"><RadioGroupItem id="campaign-audience-policy-snapshot" value="SNAPSHOT" className="mt-0.5" /><Label htmlFor="campaign-audience-policy-snapshot" className="font-normal leading-5">Fixed: the people in the audience when it&apos;s approved</Label></div>
                <div className="flex items-start gap-2"><RadioGroupItem id="campaign-audience-policy-dynamic" value="DYNAMIC" className="mt-0.5" /><Label htmlFor="campaign-audience-policy-dynamic" className="font-normal leading-5">Live: whoever matches when it sends (needs a recipient cap)</Label></div>
              </RadioGroup>
            )}
          </fieldset>
          <Button type="button" size="xs" variant="ghost" aria-expanded={open.caps || draft.audiencePolicy === "DYNAMIC"} aria-controls="campaign-caps" onClick={() => setOpen((value) => ({ ...value, caps: !value.caps }))}>
            {open.caps || draft.audiencePolicy === "DYNAMIC" ? <ChevronDown className="size-3.5" aria-hidden /> : <ChevronRight className="size-3.5" aria-hidden />}Recipient cap and budget{draft.audiencePolicy === "DYNAMIC" ? " (a live audience needs a cap)" : " (optional)"}
          </Button>
        </div>
        {open.caps || draft.audiencePolicy === "DYNAMIC" ? (
        <div className="grid items-start gap-3 @2xl:grid-cols-2" id="campaign-caps">
          <FormField id="campaign-max-recipients" label="Recipient cap" error={errors["campaign-max-recipients"]} help="Above it, the send is held for a new approval; it's never cut short.">
            <Input inputMode="numeric" value={draft.maxRecipients} disabled={disabled} onChange={(event) => update({ maxRecipients: event.target.value })} />
          </FormField>
          <FormField id="campaign-budget" label="Budget (credits per send)" error={errors["campaign-budget"]} help="The most credits one send may use. Sending stops when it's reached. Each repeat gets its own budget; resends and the A/B follow-up share the original send's.">
            <Input inputMode="numeric" value={draft.budgetCredits} disabled={disabled} onChange={(event) => update({ budgetCredits: event.target.value })} />
          </FormField>
        </div>
        ) : null}
      </Section>

      <Section id="composer-schedule" className={ANCHOR} title="Schedule">
        <ScheduleEditor id="campaign-schedule" draft={draft.schedule} onChange={(schedule) => update({ schedule })} workspaceTimeZone={workspaceTimeZone} disabled={disabled}
          error={errors["campaign-schedule"] ?? errors["campaign-timezone"] ?? errors["campaign-late-send"] ?? errors["campaign-quiet-hours"]} />
      </Section>

      {/* Both optional parts collapsed: side by side on a wide form, so they take one line. */}
      <div className={open.tracking || open.ab ? undefined : "@3xl:grid @3xl:grid-cols-2 @3xl:gap-x-6"}>
      <OptionalSection id="composer-tracking" className="first:pt-3" title="Tracking" description="Open and click tracking for this campaign. Opens are estimates; unsubscribe links are never tracked."
        open={open.tracking} onToggle={() => setOpen((value) => ({ ...value, tracking: !value.tracking }))}
        summary={`${trackingOn ? "Opens and clicks are tracked" : "Tracking is off"}${Object.values(draft.utm).some((value) => !!value?.trim()) ? ", UTM tags set" : ", no UTM tags"}.`}>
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
          <div className="grid gap-2 @md:grid-cols-2 @3xl:grid-cols-5">
            {UTM_KEYS.map((key) => (
              <div key={key} className="space-y-1">
                <label htmlFor={`campaign-${key}`} className="text-xs">{UTM_LABELS[key]} <span className="font-mono text-muted-foreground">({key})</span></label>
                <Input id={`campaign-${key}`} value={draft.utm[key] ?? ""} maxLength={200} disabled={disabled} onChange={(event) => update({ utm: { ...draft.utm, [key]: event.target.value } })} />
              </div>
            ))}
          </div>
          {errors["campaign-utm"] ? <p className="text-xs text-destructive">{errors["campaign-utm"]}</p> : null}
        </fieldset>
      </OptionalSection>

      <OptionalSection id="composer-ab" className="last:border-b" title="A/B test" description="Optional. You choose which version the rest get, after looking at the results."
        open={open.ab} onToggle={() => setOpen((value) => ({ ...value, ab: !value.ab }))} summary={draft.abTest ? `${draft.abTest.variants.length + 1} versions set up.` : "No A/B test."}>
        <AbTestEditor id="campaign-ab" value={draft.abTest} onChange={(abTest) => update({ abTest: abTest && !draft.abTest ? { ...abTest, variants: abTest.variants.map((variant) => ({ ...variant, subject: variant.subject || draft.subject })) } : abTest })}
          templates={templateOptions} senders={senders ?? []} trackingOn={trackingOn} recurring={draft.schedule.mode === "RECURRING"} error={errors["campaign-ab"]} disabled={disabled} />
      </OptionalSection>
      </div>

      <Section id="composer-cost" className={ANCHOR} title="Recipients and cost">
        <EstimatePanel campaignId={current?.id ?? null} dirty={dirty} ensureSaved={editable ? ensureSaved : undefined} disabled={busy !== null} onEstimated={() => setCostChecked(true)} />
      </Section>
      </div>
      </div>

      <div className="sticky bottom-0 z-10 flex flex-wrap items-center justify-end gap-3 border-t bg-background/95 py-3 backdrop-blur in-data-[chat-button=on]:pr-20">
        {editable ? (
          <label className="mr-auto inline-flex items-center gap-2 text-sm">
            <Checkbox checked={requestReview} onCheckedChange={(checked) => setRequestReview(checked === true)} disabled={busy !== null} />
            <span>Ask for a review before it can be sent</span>
          </label>
        ) : null}
        <Button type="button" variant="outline" onClick={onSave} isLoading={busy === "save"} disabled={!editable || busy !== null}>Save draft</Button>
        <Button type="button" onClick={onSubmit} isLoading={busy === "submit"} disabled={!editable || busy !== null}>{submitLabel(draft, requestReview)}</Button>
      </div>

      {/* CA-12 (owner, 21 Dec 2026: dialog after submit): what happens next. */}
      <StandardDialog
        open={!!afterSubmit}
        onClose={() => { if (afterSubmit && !afterBusy) openCampaign(afterSubmit.id); }}
        title={afterSubmit?.status === "APPROVED" ? "Approved" : afterSubmit?.status === "PENDING_APPROVAL" ? "Sent for approval" : "Submitted"}
        actions={afterSubmit?.status === "APPROVED" ? (
          <>
            <Button type="button" variant="ghost" disabled={afterBusy !== null} onClick={() => openCampaign(afterSubmit.id)}>Later</Button>
            <Button type="button" variant={afterSubmit.scheduledAt || afterSubmit.recurrence ? "outline" : "default"} isLoading={afterBusy === "launch"} disabled={afterBusy !== null} onClick={() => void afterSubmitAction("launch")}>Send now</Button>
            {afterSubmit.scheduledAt || afterSubmit.recurrence ? (
              <Button type="button" isLoading={afterBusy === "schedule"} disabled={afterBusy !== null} onClick={() => void afterSubmitAction("schedule")}>
                {afterSubmit.recurrence ? "Start the schedule" : `Schedule for ${formatWorkspaceDateTime(afterSubmit.scheduledAt!)}`}
              </Button>
            ) : null}
          </>
        ) : afterSubmit ? <Button type="button" onClick={() => openCampaign(afterSubmit.id)}>Open the campaign</Button> : null}
      >
        {afterSubmit?.status === "APPROVED" ? (
          <p className="text-sm">
            {afterSubmit.recurrence
              ? "It can send now. Start the repeating schedule, send once now, or decide later on the campaign page."
              : afterSubmit.scheduledAt
                ? `Schedule it for ${formatWorkspaceDateTime(afterSubmit.scheduledAt)}${afterSubmit.scheduleTimezone ? ` (${afterSubmit.scheduleTimezone})` : ""}, send it now, or decide later on the campaign page.`
                : "Send it now, or later from the campaign page."}
          </p>
        ) : afterSubmit?.status === "PENDING_APPROVAL" ? (
          <p className="text-sm">An approver has to approve it first. You can schedule it or send it once it&apos;s approved.</p>
        ) : <p className="text-sm">The campaign was submitted. Its page shows what happens next.</p>}
      </StandardDialog>
    </div>
  );
}
