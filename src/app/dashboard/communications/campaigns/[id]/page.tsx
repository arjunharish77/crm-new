"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { toast } from "sonner";
import { Pencil } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { PageHeader } from "@/components/layout/page-header";
import { PageTabs, usePageTab } from "@/components/common/page-tabs";
import { DescriptionList, Section } from "@/components/common/section";
import { ErrorState } from "@/components/common/error-state";
import { useAskText, useConfirm } from "@/components/common/dialogs-provider";
import { Button } from "@/components/ui/button";
import { CampaignCalendar, CampaignStatusBadge } from "@/components/communications/campaigns/campaign-list";
import { campaignActionsFor, campaignTimeline, type CampaignActionOption } from "@/components/communications/campaigns/campaign-actions";
import { ACTIVE_RUN_STATUSES, RunMonitor } from "@/components/communications/campaigns/run-monitor";
import { AbResults } from "@/components/communications/campaigns/ab-results";
import { ResendDialog } from "@/components/communications/campaigns/resend-dialog";
import { AnalyticsDataset } from "@/components/communications/campaigns/analytics-dataset";
import { CampaignOverview } from "@/components/communications/campaigns/campaign-overview";
import { audienceFieldLabel } from "@/components/communications/campaigns/audience-picker";
import { ApprovedTemplatePreview } from "@/components/communications/campaigns/approved-template-preview";
import { useAuth } from "@/providers/auth-provider";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";
import { TableSkeleton } from "@/components/common/skeletons";
import { humanizeEnum } from "@/lib/display/status";
import { EXCLUSION_REASON_TEXT, CAMPAIGNS_PATH, apiProblem, formatNumber, type AbTestResultView, type CalendarView, type CampaignVersionView, type CampaignView, type RunView } from "@/components/communications/campaigns/types";

// Communications › Campaigns › one campaign (P3 WP-3O): status and actions (WP-3A/3H: approve, reject
// with a reason, schedule, send now, pause, resume, cancel), the status timeline, the run monitor
// (WP-3F: progress, counts incl. Do not Email skips, held reasons; resend dialog WP-3I), A/B results and
// the winner choice (WP-3I), analytics (WP-3L, "attributed, not caused", opens are estimates) and the
// campaign's calendar (WP-3E). Every action re-reads the campaign; a version conflict reloads quietly.
// UI audit 2026-12-16: CA-02 the sender's name and address, CA-03 source, snapshot and fields in words,
// CA-04 destructive actions styled destructive, CA-05 plain labels, CA-10 skeletons while loading.
// UI review 2026-12-23 (K10): Reject and Cancel campaign are outlined with red text, not filled red,
// so they never outweigh "Edit and submit"; each still asks before it does anything.

const SOURCE_TEXT: Record<string, string> = {
  LEAD_LIST: "A lead list",
  SAVED_VIEW: "A saved view",
  FILTER: "Leads matching a filter",
  OPPORTUNITY: "Opportunities matching a filter",
};
const SNAPSHOT_TEXT: Record<string, string> = { READY: "Ready", PENDING: "Being built", BUILDING: "Being built", FAILED: "Couldn't be built" };
const AUTOMATIC_SENDER = "Automatic (routing rules, then the default sender)";

type AudienceView = {
  definition: { sourceType: string | null; module: string | null; policy: string; policyForced: boolean; maxRecipients: number | null; fields: string[]; recordCountAtFreeze: number | null } | null;
  snapshot: { status: string; memberCount: number; statusReason: string | null } | null;
};

const TABS = [
  { value: "overview", label: "Overview" },
  { value: "sends", label: "Sends" },
  { value: "ab", label: "A/B test" },
  { value: "analytics", label: "Analytics" },
  { value: "calendar", label: "Calendar" },
] as const;
type TabKey = (typeof TABS)[number]["value"];

export default function EmailCampaignPage() {
  const params = useParams<{ id: string }>();
  const id = String(params?.id ?? "");
  const confirm = useConfirm();
  const askText = useAskText();
  const [campaign, setCampaign] = useState<CampaignView | null>(null);
  const { user } = useAuth();
  // Templates are managed by workspace admins only; everyone with the campaign sees the preview (CA-17).
  const isWorkspaceAdmin = !!(user as { isTenantAdmin?: boolean; isPlatformAdmin?: boolean } | null)?.isTenantAdmin || !!(user as { isPlatformAdmin?: boolean } | null)?.isPlatformAdmin;
  const [versions, setVersions] = useState<CampaignVersionView[]>([]);
  const [runs, setRuns] = useState<RunView[]>([]);
  const [audience, setAudience] = useState<AudienceView | null>(null);
  const [abTests, setAbTests] = useState<AbTestResultView[] | null>(null);
  const [calendar, setCalendar] = useState<CalendarView | null>(null);
  const [failed, setFailed] = useState<{ kind: "error" | "permission"; message: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [resendRun, setResendRun] = useState<RunView | null>(null);
  const [tab, setTab] = usePageTab(TABS, "overview");
  const [senderLabel, setSenderLabel] = useState<string | null>(null);
  const base = `/communications/campaigns/${encodeURIComponent(id)}`;

  const loadRuns = useCallback(async () => {
    const data = await apiFetch<{ runs: RunView[] }>(`${base}/runs`).catch(() => ({ runs: [] as RunView[] }));
    setRuns(data.runs);
  }, [base]);

  const load = useCallback(async () => {
    setFailed(null);
    try {
      const data = await apiFetch<{ campaign: CampaignView }>(base);
      setCampaign(data.campaign);
      const [versionList, audienceView] = await Promise.all([
        apiFetch<CampaignVersionView[] | { versions: CampaignVersionView[] }>(`${base}/versions`).catch(() => []),
        apiFetch<AudienceView>(`${base}/audience`).catch(() => null),
      ]);
      setVersions(Array.isArray(versionList) ? versionList : versionList.versions ?? []);
      setAudience(audienceView);
      await loadRuns();
    } catch (error) {
      setFailed({ kind: (error as { status?: number })?.status === 403 ? "permission" : "error", message: apiProblem(error, "The campaign couldn't be loaded.").message });
    }
  }, [base, loadRuns]);
  useEffect(() => { void load(); }, [load]);

  // CA-02: show the chosen sender as "name <address>" (the same list the composer offers).
  const senderId = campaign?.senderIdentityId ?? null;
  useEffect(() => {
    if (!senderId) { setSenderLabel(null); return; }
    let active = true;
    apiFetch<{ senders: Array<{ id: string; name: string; address: string }> }>("/communications/email-senders/available?category=MARKETING")
      .then((data) => {
        const sender = (data?.senders ?? []).find((item) => item.id === senderId);
        if (active) setSenderLabel(sender ? `${sender.name} <${sender.address}>` : "A chosen sender (not one you can use)");
      })
      .catch(() => { if (active) setSenderLabel("A chosen sender"); });
    return () => { active = false; };
  }, [senderId]);

  const loadAb = useCallback(async () => {
    try {
      setAbTests((await apiFetch<{ tests: AbTestResultView[] }>(`${base}/ab-results`)).tests);
    } catch {
      setAbTests([]);
    }
  }, [base]);
  useEffect(() => { if (tab === "ab" && abTests === null) void loadAb(); }, [tab, abTests, loadAb]);
  useEffect(() => {
    if (tab !== "calendar" || calendar) return;
    apiFetch<CalendarView>("/communications/campaigns/calendar").then(setCalendar).catch(() => setCalendar({ timeZone: "", occurrences: [], truncated: false }));
  }, [tab, calendar]);

  // The run monitor refreshes while a send is active and the Sends tab is open.
  const active = runs.some((run) => ACTIVE_RUN_STATUSES.includes(run.status));
  useEffect(() => {
    if (tab !== "sends" || !active) return;
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") void loadRuns(); }, 15_000);
    return () => window.clearInterval(timer);
  }, [tab, active, loadRuns]);

  const rights = campaign?.rights ?? { manage: false, approve: false };
  const currentUserId = user?.id ?? null;
  const versionAuthor = versions.length ? [...versions].sort((a, b) => b.versionNumber - a.versionNumber)[0].createdBy : null;
  const actions = useMemo(() => (campaign ? campaignActionsFor(campaign, rights, { currentUserId, versionAuthor }) : []), [campaign, rights, currentUserId, versionAuthor]);
  const timeline = useMemo(() => (campaign ? campaignTimeline(campaign, versions, runs) : []), [campaign, versions, runs]);

  const runAction = async (option: CampaignActionOption) => {
    if (!campaign) return;
    let reason: string | null = null;
    if (option.reason !== "none" && (option.action === "reject" || option.action === "cancel" || option.action === "withdraw")) {
      reason = await askText({
        title: `${option.label}: ${campaign.name}`,
        label: option.reason === "required" ? "Reason (required, shown to the author)" : "Reason (optional)",
        confirmLabel: option.label,
        destructive: option.destructive,
        required: option.reason === "required",
      });
      if (reason === null) return;
    } else if (option.confirm) {
      const ok = await confirm({ title: `${option.label}?`, description: option.confirm, confirmLabel: option.label, destructive: option.destructive });
      if (!ok) return;
    }
    setBusy(option.action);
    try {
      const result = await apiFetch<{ campaign: CampaignView }>(`${base}/transitions`, {
        method: "POST", body: JSON.stringify({ action: option.action, expectedLockVersion: campaign.lockVersion, ...(reason ? { reason } : {}) }),
      });
      setCampaign(result.campaign);
      toast.success(`${option.label}: done`);
      await load();
    } catch (error) {
      const problem = apiProblem(error, "That didn't work.");
      if (problem.code === "CAMPAIGN_VERSION_CONFLICT") {
        toast.message("The campaign changed meanwhile (for example the scheduler moved to the next send). It has been reloaded; try again.");
        await load();
      } else {
        toast.error(problem.errors.length ? problem.errors.map((item) => item.message).join(" ") : problem.message);
      }
    } finally {
      setBusy(null);
    }
  };

  const cancelFollowUp = async (run: RunView) => {
    const reason = await askText({ title: `Cancel this ${run.kind === "RESEND" ? "resend" : "A/B remainder"}?`, description: "Queued emails no one has started sending are cancelled and their credits released. Accepted emails aren't recalled.", label: "Reason (optional)", confirmLabel: "Cancel it", destructive: true });
    if (reason === null) return;
    try {
      await apiFetch(`${base}/runs/${encodeURIComponent(run.id)}/cancel`, { method: "POST", body: JSON.stringify(reason ? { reason } : {}) });
      toast.success("Cancelled");
      await load();
    } catch (error) {
      toast.error(apiProblem(error, "It couldn't be cancelled.").message);
    }
  };

  const chooseWinner = async (test: AbTestResultView, choice: { action: "select"; variantKey: string; early: boolean; reason: string } | { action: "skip"; reason: string }) => {
    setBusy(`ab:${test.runId}`);
    try {
      const body = choice.action === "skip"
        ? { action: "skip", ...(choice.reason.trim() ? { reason: choice.reason.trim() } : {}) }
        : { action: "select", variantKey: choice.variantKey, ...(choice.early ? { early: true } : {}), ...(choice.reason.trim() ? { reason: choice.reason.trim() } : {}) };
      await apiFetch(`${base}/ab-winner`, { method: "POST", body: JSON.stringify(body) });
      toast.success(choice.action === "skip" ? "Nothing more will be sent to the held recipients" : `Version ${choice.variantKey} goes to the held recipients`);
      setAbTests(null);
      await load();
    } catch (error) {
      const problem = apiProblem(error, "The choice couldn't be saved.");
      toast.error(problem.earliestAt ? `${problem.message} The window ends ${formatWorkspaceDateTime(problem.earliestAt)}.` : problem.message);
    } finally {
      setBusy(null);
    }
  };

  const header = (
    <PageHeader
      title={campaign?.name ?? "Email campaign"}
      backHref={CAMPAIGNS_PATH}
      backLabel="Campaigns"
      meta={campaign ? <CampaignStatusBadge status={campaign.status} /> : undefined}
      primaryAction={campaign && rights.manage && ["DRAFT", "PENDING_APPROVAL", "APPROVED", "SCHEDULED", "REJECTED"].includes(campaign.status)
        ? <Button asChild variant={campaign.status === "DRAFT" ? "default" : "outline"}><Link href={`${CAMPAIGNS_PATH}/${encodeURIComponent(id)}/edit`}><Pencil className="size-4" aria-hidden />{campaign.status === "DRAFT" ? "Edit and submit" : "Edit"}</Link></Button>
        : undefined}
      secondaryActions={actions.length ? (
        <div className="flex flex-wrap gap-2">
          {actions.map((option) => option.disabledReason ? (
            // CA-18: approve/reject on your own campaign: visible, not usable, with the reason.
            <span key={option.action} className="inline-flex" title={option.disabledReason}>
              <Button type="button" size="sm" variant="outline" disabled aria-describedby={`campaign-action-${option.action}-why`}>{option.label}</Button>
              <span id={`campaign-action-${option.action}-why`} className="sr-only">{option.disabledReason}</span>
            </span>
          ) : (
            <Button key={option.action} type="button" size="sm" variant={option.action === "approve" || option.action === "launch" ? "default" : "outline"} className={option.destructive ? "text-destructive hover:text-destructive" : undefined} isLoading={busy === option.action} disabled={busy !== null} onClick={() => runAction(option)}>
              {option.label}
            </Button>
          ))}
          {actions.some((option) => option.disabledReason) ? <p className="w-full text-xs text-muted-foreground">You created or submitted this campaign, so another approver has to approve or reject it.</p> : null}
        </div>
      ) : undefined}
    />
  );
  if (failed) return <div className="min-w-0 space-y-4">{header}<ErrorState kind={failed.kind} description={failed.message} onRetry={failed.kind === "error" ? load : undefined} /></div>;
  if (!campaign) return <div className="min-w-0 space-y-4">{header}<FormSkeleton rows={4} /></div>;

  const visibleTabs = TABS.filter((item) => item.value !== "ab" || !!campaign.abTest || runs.some((run) => run.ab));
  const current: TabKey = visibleTabs.some((item) => item.value === tab) ? tab : "overview";
  const reasons = Object.entries((runs[0]?.counts ?? {}) as Record<string, number>).filter(([key]) => key in EXCLUSION_REASON_TEXT);

  return (
    <div className="min-w-0 space-y-4">
      {header}
      {campaign.statusReason && ["REJECTED", "FAILED", "PAUSED", "CANCELLED"].includes(campaign.status) ? <p className="rounded-lg border bg-muted/40 px-3 py-2 text-sm"><span className="font-medium">Reason: </span>{campaign.statusReason}</p> : null}
      <PageTabs tabs={visibleTabs} value={current} onChange={setTab} label="Campaign sections" />
      <div role="tabpanel" aria-labelledby={`tab-${current}`} className="min-w-0 space-y-4">
        {current === "overview" ? (
          <>
            <Section title="Summary" layout="split">
              <DescriptionList columns={2} items={[
                { label: "Subject", value: campaign.subject ?? "—" },
                { label: "Template", value: campaign.templateId ? (isWorkspaceAdmin ? <Link className="underline underline-offset-2" href={`/dashboard/communications/templates/${encodeURIComponent(campaign.templateId)}`}>View template</Link> : "A template (preview below)") : "Plain email" },
                { label: "Sender", value: campaign.senderIdentityId ? <span className="break-all">{senderLabel ?? "Loading…"}</span> : AUTOMATIC_SENDER },
                { label: "Schedule", value: campaign.recurrence ? `Repeats (${campaign.recurrence.freq.toLowerCase()}) at ${campaign.recurrence.time}, ${campaign.scheduleTimezone ?? "workspace time"}` : campaign.scheduledAt ? `${formatWorkspaceDateTime(campaign.scheduledAt)}${campaign.scheduleTimezone ? ` (${campaign.scheduleTimezone})` : ""}` : "Not scheduled" },
                { label: "Next send", value: campaign.nextOccurrenceAt ? formatWorkspaceDateTime(campaign.nextOccurrenceAt) : "—" },
                { label: "Late sending", value: campaign.missedRunPolicy?.lateSend ? `On, up to ${campaign.missedRunPolicy.lateSendMaxMinutes ?? 1440} minutes` : "Off: more than 30 minutes late is skipped" },
                { label: "Tracking", value: campaign.trackingMode === "ON" ? "Opens (estimates) and clicks" : "Off" },
                { label: "Recipient cap", value: campaign.maxRecipients ? formatNumber(campaign.maxRecipients) : "None" },
                { label: "Budget per send", value: campaign.budgetCredits !== null ? `${formatNumber(campaign.budgetCredits)} credits` : "None" },
                { label: "A/B test", value: campaign.abTest ? `${campaign.abTest.variants.length + 1} versions, ${campaign.abTest.testPercent >= 100 ? "everyone split" : `${campaign.abTest.testPercent} % test share`}` : "No" },
              ]} />
            </Section>
            {/* CA-17 (21 Dec 2026): the email itself, for everyone who can open the campaign (managers included). */}
            <Section title="Email preview" layout="split" description={campaign.templateId ? "The approved template version this campaign uses, with sample values." : "The plain email this campaign sends."}>
              {campaign.templateId ? <ApprovedTemplatePreview templateId={campaign.templateId} />
                : campaign.body?.trim() ? <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-lg border bg-muted/30 p-3 text-sm">{campaign.body}</pre>
                  : <p className="text-sm text-muted-foreground">No email content yet.</p>}
            </Section>
            <Section title="Audience" layout="split" description="As frozen when the campaign was submitted. No addresses are shown here.">
              {audience?.definition ? (
                <DescriptionList columns={2} items={[
                  { label: "Source", value: audience.definition.sourceType ? SOURCE_TEXT[audience.definition.sourceType] ?? humanizeEnum(audience.definition.sourceType) : "—" },
                  { label: "At send time", value: audience.definition.policy === "DYNAMIC" ? `Live${audience.definition.policyForced ? " (repeating campaigns always are)" : ""}` : "Fixed snapshot" },
                  { label: "Records when submitted", value: formatNumber(audience.definition.recordCountAtFreeze) },
                  { label: "Snapshot", value: audience.snapshot ? `${SNAPSHOT_TEXT[audience.snapshot.status] ?? humanizeEnum(audience.snapshot.status)}, ${formatNumber(audience.snapshot.memberCount)} members` : "—" },
                  { label: "Fields used", value: audience.definition.fields.map(audienceFieldLabel).join(", ") || "—" },
                ]} />
              ) : <p className="text-sm text-muted-foreground">Not frozen yet: it is fixed when the campaign is submitted.</p>}
              {reasons.length ? <p className="text-xs text-muted-foreground">Latest send left out: {reasons.map(([key, count]) => `${EXCLUSION_REASON_TEXT[key]} ${formatNumber(count)}`).join("; ")}</p> : null}
            </Section>
            <Section title="Timeline" layout="split">
              <ol className="space-y-2 border-l pl-4" aria-label="Status timeline">
                {timeline.map((event, index) => (
                  <li key={`${event.at}-${index}`} className="text-sm">
                    <span className="block text-xs text-muted-foreground">{formatWorkspaceDateTime(event.at)}</span>
                    <span className="font-medium">{event.title}</span>{event.detail ? <span className="text-muted-foreground"> · {event.detail}</span> : null}
                  </li>
                ))}
              </ol>
            </Section>
          </>
        ) : null}
        {current === "sends" ? (
          <>
            {active ? <p role="status" className="text-xs text-muted-foreground">Updates every 15 seconds while a send is active.</p> : null}
            <RunMonitor runs={runs} canManage={rights.manage} onCancelFollowUp={cancelFollowUp} onResend={campaign.trackingMode === "ON" ? setResendRun : undefined} />
            {campaign.trackingMode !== "ON" ? <p className="text-xs text-muted-foreground">Resends to people who didn&apos;t open need tracking, which is off for this campaign.</p> : null}
          </>
        ) : null}
        {current === "ab" ? (
          abTests === null ? <FormSkeleton rows={2} />
            : <AbResults tests={abTests} canManage={rights.manage} onChoose={chooseWinner} busyRunId={busy?.startsWith("ab:") ? busy.slice(3) : null} />
        ) : null}
        {current === "analytics" ? (
          <div className="space-y-4">
            <p className="text-sm text-muted-foreground">Conversions are <strong>attributed, not caused</strong>: credited to the last campaign email click before them. <strong>Opens are estimates.</strong></p>
            <CampaignOverview params={{ campaignId: campaign.id }} title="Last 30 days at a glance" />
            <AnalyticsDataset title="Summary" datasetKey="comm_campaign_summary" params={{ campaignId: campaign.id }}
              columns={["accepted", "delivered", "deliveryRate", "bounced", "complained", "opensUnique", "openRateEstimate", "clicksUnique", "clickRate", "clicksHumanUnique", "creditsCaptured", "attributedConversions"]} />
            <AnalyticsDataset title="Sends" datasetKey="comm_campaign_runs" params={{ campaignId: campaign.id }}
              columns={["runKind", "runStatus", "startedAt", "eligible", "held", "dispatched", "accepted", "delivered", "openRateEstimate", "clickRate", "attributedConversions"]} />
            {campaign.abTest ? <AnalyticsDataset title="Versions" datasetKey="comm_campaign_variants" params={{ campaignId: campaign.id }}
              columns={["runKind", "comparison", "variantKey", "assigned", "delivered", "openRateEstimate", "clickRate", "attributedConversions"]} /> : null}
            <AnalyticsDataset title="Links" datasetKey="comm_campaign_links" params={{ campaignId: campaign.id }}
              columns={["variantKey", "label", "url", "clicksTotal", "clicksUnique", "clicksHumanUnique", "clicksAutomated", "attributedConversions"]} />
          </div>
        ) : null}
        {current === "calendar" ? (
          !calendar ? <TableSkeleton rows={3} columns={3} hasToolbar={false} />
            : (() => {
              const mine = calendar.occurrences.filter((entry) => entry.campaignId === campaign.id);
              return mine.length ? <CampaignCalendar entries={mine} timeZone={calendar.timeZone} truncated={calendar.truncated} /> : <p className="text-sm text-muted-foreground">Nothing planned for this campaign in the next 31 days.</p>;
            })()
        ) : null}
      </div>
      <ResendDialog campaignId={campaign.id} run={resendRun} onClose={() => setResendRun(null)} onDone={() => { setResendRun(null); void load(); }} />
    </div>
  );
}
