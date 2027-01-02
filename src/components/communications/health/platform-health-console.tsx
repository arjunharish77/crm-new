"use client";

import { useCallback, useEffect, useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { ErrorState } from "@/components/common/error-state";
import { Section, DescriptionList } from "@/components/common/section";
import { StatusBadge } from "@/components/common/status-badge";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { countTone, queueAgeTone, quotaTone, type HealthTone, type HeartbeatStatus } from "@/lib/communication-reports/health";
import { humanizeEnum, type StatusTone } from "@/lib/display/status";
import { countOf, plainStatus } from "@/lib/display/labels";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";

// Communications P2 WP-M: the Super Admin "Email health" screen. Read only; every action stays on the
// existing console it links to (controls, domains, routing, credits, reputation, platform email, jobs).

type Stuck = { unknownAcceptance: number; unknownAcceptanceOverAnHour: number; oldestUnknownAgeMs: number | null; needsManualDecision: number } | null;
export type PlatformHealthView = {
  generatedAt: string;
  service: { readable: boolean; heartbeats: Array<{ worker: string; seenAt: string | null; status: HeartbeatStatus; version: string | null; queueAgesMs: Record<string, number> }> | null };
  queues: Array<{ key: string; label: string; count: number | null; oldestAgeMs: number | null }>;
  quota: null | { configuredDailyQuota: number; accepted24h: number | null; headroom: number | null; usagePercent: number | null; accountPausedErrors1h: number | null; readable: boolean; mode: string };
  quarantine: { projectionQuarantined: number | null; projectionFailed: number | null; projectionRetrying: number | null; communicationDeadLetters24h: number | null; sqsDeadLetterDepth: number | null };
  stuck: { tenant: Stuck; platform: Stuck };
  reconciliation: null | { runDay: string; status: string; finishedAt: string | null; mismatchCount: number };
  tenants: Array<{
    tenantId: string; tenantName: string; tenantStatus: string | null; route: string | null;
    reputation: null | { state: string; observedState: string; domainsNeedingAttention: number };
    domains: { verified: number | null; total: number | null }; configurationSetsReady: number | null;
    queued: number; oldestQueuedAgeMs: number | null; unknownAcceptance: number; needsManualDecision: number;
  }>;
  links: ReadonlyArray<{ href: string; label: string; purpose: string }>;
};

const TONE: Record<HealthTone, StatusTone> = { OK: "success", WARN: "warning", ALERT: "danger" };
const HEARTBEAT: Record<HeartbeatStatus, { label: string; tone: StatusTone }> = {
  FRESH: { label: "Ready", tone: "success" },
  STALE: { label: "Late", tone: "warning" },
  DOWN: { label: "Not reporting", tone: "danger" },
};
const ROUTE: Record<string, string> = { LEGACY: "Own connector", SES_CANARY: "Trial", SES: "Unnatify email", BLOCKED: "Unnatify only" };
const REPUTATION_TONE: Record<string, StatusTone> = { NORMAL: "success", WARNED: "warning", RESTRICTED: "danger", PAUSED: "danger" };

export function formatAge(ms: number | null): string {
  if (ms === null) return "—";
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} d`;
}

// Worker and queue names arrive as stored ("event-projector", "tenantOutbox"); shown in words, the stored name kept as a tooltip.
const plainName = (value: string) => humanizeEnum(value.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[.:]+/g, "_"));
// Two sections side by side on a wide screen, stacked below it (UI review 23 Dec 2026, L5: the page was two screens long).
const PAIR = "grid min-w-0 gap-x-8 border-b lg:grid-cols-2";
const PAIR_FIRST = "first:pt-3 lg:border-b-0";

const count = (value: number | null | undefined, unavailable = "Not available") => (value === null || value === undefined ? unavailable : value.toLocaleString("en-IN"));

export function HealthSummary({ view }: { view: PlatformHealthView }) {
  const beats = view.service.heartbeats;
  return (
    <div className="min-w-0">
      <Section title="Communications service" description="Each worker reports in regularly with the age of its queues. Ready means it reported in recently; the service's own readiness check can't be reached from the CRM.">
        {!view.service.readable || beats === null ? (
          <p className="text-sm text-muted-foreground">Not readable: the CRM login can&apos;t read the service tables. Ask engineering to run <code className="break-all">comm_admin_grant_crm_reader</code> for the CRM login.</p>
        ) : beats.length === 0 ? (
          <p className="text-sm text-muted-foreground">No worker has reported yet.</p>
        ) : (
          <Table exportName="Communications workers" data-phone-cards>
            <TableHeader><TableRow><TableHead>Worker</TableHead><TableHead>State</TableHead><TableHead>Last heard from</TableHead><TableHead>Oldest item in each queue</TableHead><TableHead>Version</TableHead></TableRow></TableHeader>
            <TableBody>
              {beats.map((beat) => (
                <TableRow key={beat.worker}>
                  <TableCell className="font-medium" title={beat.worker}>{plainName(beat.worker)}</TableCell>
                  <TableCell><StatusBadge tone={HEARTBEAT[beat.status].tone} label={HEARTBEAT[beat.status].label} /></TableCell>
                  <TableCell>{beat.seenAt ? formatWorkspaceDateTime(beat.seenAt) : "—"}</TableCell>
                  <TableCell className="text-xs">{Object.keys(beat.queueAgesMs).length ? Object.entries(beat.queueAgesMs).map(([key, ms]) => `${plainName(key)} ${formatAge(ms)}`).join(", ") : "—"}</TableCell>
                  <TableCell className="text-xs">{beat.version ?? "—"}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Section>

      <div className={PAIR}>
      <Section title="Queues" description="Items waiting now and the age of the oldest one that is due." className={PAIR_FIRST}>
        <Table exportName="Communications queues" data-phone-cards>
          <TableHeader><TableRow><TableHead>Queue</TableHead><TableHead className="text-right">Waiting</TableHead><TableHead className="text-right">Oldest</TableHead><TableHead>State</TableHead></TableRow></TableHeader>
          <TableBody>
            {view.queues.map((q) => (
              <TableRow key={q.key}>
                <TableCell>{q.label}</TableCell>
                <TableCell className="text-right">{count(q.count)}</TableCell>
                <TableCell className="text-right">{formatAge(q.oldestAgeMs)}</TableCell>
                <TableCell>{q.count === null ? <StatusBadge tone="neutral" label="Not available" /> : <StatusBadge tone={TONE[queueAgeTone(q.oldestAgeMs)]} label={queueAgeTone(q.oldestAgeMs) === "OK" ? "On time" : "Slow"} />}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Section>

      <Section title="Amazon SES quota" description="Shared by every workspace. The quota is the Super Admin setting on the reputation page; the live SES quota isn't visible to the CRM.">
        {view.quota ? (
          <DescriptionList compact items={[
            { label: "Quota set for 24 hours", value: count(view.quota.configuredDailyQuota) },
            { label: "Accepted in the last 24 hours", value: view.quota.readable ? count(view.quota.accepted24h) : "Not readable" },
            { label: "Left to send", value: view.quota.headroom === null ? "Not readable" : <span className="inline-flex items-center gap-2">{count(view.quota.headroom)} <StatusBadge tone={TONE[quotaTone(view.quota.usagePercent)]} label={view.quota.usagePercent === null ? "—" : `${view.quota.usagePercent}% used`} /></span> },
            { label: "Sends refused because the account is paused (1 hour)", value: count(view.quota.accountPausedErrors1h, "Not readable") },
            { label: "Reputation limits", value: view.quota.mode === "ENFORCE" ? "Enforced" : "Observe only" },
          ]} />
        ) : <p className="text-sm text-muted-foreground">Not available: the reputation settings don&apos;t exist in this database yet.</p>}
      </Section>
      </div>

      <div className={PAIR}>
      <Section title="Events and jobs set aside" className={PAIR_FIRST}>
        <DescriptionList compact items={[
          { label: "Provider events set aside for review", value: <span className="inline-flex items-center gap-2">{count(view.quarantine.projectionQuarantined)} {view.quarantine.projectionQuarantined ? <StatusBadge tone={TONE[countTone(view.quarantine.projectionQuarantined)]} label="Review" /> : null}</span> },
          { label: "Provider events failed", value: count(view.quarantine.projectionFailed) },
          { label: "Provider events being retried", value: count(view.quarantine.projectionRetrying) },
          { label: "Communications jobs that gave up (24 hours)", value: count(view.quarantine.communicationDeadLetters24h) },
          { label: "AWS queues of failed messages", value: "Not visible to the CRM: see the AWS alarms" },
        ]} />
      </Section>

      <Section title="Stuck messages" description="Sends that may have reached Amazon SES with no answer yet, and messages waiting for a person to decide.">
        <DescriptionList compact items={[
          { label: "Workspace email: no answer yet", value: view.stuck.tenant ? `${count(view.stuck.tenant.unknownAcceptance)} (${count(view.stuck.tenant.unknownAcceptanceOverAnHour)} over an hour; oldest ${formatAge(view.stuck.tenant.oldestUnknownAgeMs)})` : "Not available" },
          { label: "Workspace email: waiting for a decision", value: count(view.stuck.tenant?.needsManualDecision) },
          { label: "Platform email: no answer yet", value: view.stuck.platform ? `${count(view.stuck.platform.unknownAcceptance)} (${count(view.stuck.platform.unknownAcceptanceOverAnHour)} over an hour)` : "Not available" },
          { label: "Platform email: waiting for a decision", value: count(view.stuck.platform?.needsManualDecision) },
          { label: "Latest credit reconciliation", value: view.reconciliation ? `${view.reconciliation.runDay}: ${plainStatus(view.reconciliation.status).toLowerCase()}, ${countOf(view.reconciliation.mismatchCount, "mismatch", "mismatches")}` : "Not run yet" },
        ]} />
      </Section>
      </div>
    </div>
  );
}

export function TenantHealthTable({ tenants }: { tenants: PlatformHealthView["tenants"] }) {
  if (!tenants.length) return <p className="text-sm text-muted-foreground">No workspace uses Communications email yet.</p>;
  return (
    <Table exportName="Email health by workspace" data-phone-cards>
      <TableHeader><TableRow>
        <TableHead>Workspace</TableHead><TableHead>Route</TableHead><TableHead>Reputation</TableHead><TableHead className="text-right">Domains verified</TableHead>
        <TableHead className="text-right">Tracking sets ready</TableHead><TableHead className="text-right">Queued (oldest)</TableHead><TableHead className="text-right">No answer yet</TableHead><TableHead className="text-right">Need a decision</TableHead>
      </TableRow></TableHeader>
      <TableBody>
        {tenants.map((t) => (
          <TableRow key={t.tenantId}>
            <TableCell className="font-medium">{t.tenantName}{t.tenantStatus && t.tenantStatus !== "ACTIVE" ? <span className="ml-2 text-xs text-muted-foreground">({plainStatus(t.tenantStatus).toLowerCase()})</span> : null}</TableCell>
            <TableCell>{t.route ? ROUTE[t.route] ?? humanizeEnum(t.route) : "—"}</TableCell>
            <TableCell>
              {t.reputation ? (
                <span className="inline-flex flex-wrap items-center gap-1">
                  <StatusBadge tone={REPUTATION_TONE[t.reputation.state] ?? "neutral"} label={humanizeEnum(t.reputation.state)} />
                  {t.reputation.observedState !== t.reputation.state ? <span className="text-xs text-muted-foreground">would be {humanizeEnum(t.reputation.observedState).toLowerCase()}</span> : null}
                  {t.reputation.domainsNeedingAttention ? <span className="text-xs text-muted-foreground">{countOf(t.reputation.domainsNeedingAttention, "domain")} to check</span> : null}
                </span>
              ) : "—"}
            </TableCell>
            <TableCell className="text-right">{t.domains.verified === null ? "—" : `${t.domains.verified} of ${t.domains.total ?? 0}`}</TableCell>
            <TableCell className="text-right">{t.configurationSetsReady === null ? "—" : `${t.configurationSetsReady} of 2`}</TableCell>
            <TableCell className="text-right">{t.queued}{t.oldestQueuedAgeMs !== null ? ` (${formatAge(t.oldestQueuedAgeMs)})` : ""}</TableCell>
            <TableCell className="text-right">{t.unknownAcceptance}</TableCell>
            <TableCell className="text-right">{t.needsManualDecision}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

export function PlatformHealthConsole() {
  const [view, setView] = useState<PlatformHealthView | null>(null);
  const [failed, setFailed] = useState(false);
  const load = useCallback(async () => {
    setFailed(false);
    try {
      setView(await apiFetch<PlatformHealthView>("/platform-admin/communications/health"));
    } catch {
      setFailed(true);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  if (failed) return <ErrorState title="Email health couldn't be loaded" onRetry={load} />;
  if (!view) return <FormSkeleton rows={3} />;
  return (
    <div className="min-w-0">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">Read at {formatWorkspaceDateTime(view.generatedAt)}</p>
        <Button variant="outline" size="sm" onClick={() => void load()}>Refresh</Button>
      </div>
      <HealthSummary view={view} />
      <Section title="Workspaces" description="Route and reputation per workspace with any Communications state. Change them on the routing and reputation pages.">
        <TenantHealthTable tenants={view.tenants} />
      </Section>
      <Section title="Where to act">
        <ul className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
          {view.links.map((link) => (
            <li key={link.href} className="rounded-md border bg-card px-3 py-2">
              <HoverLink href={link.href} className="text-sm font-medium underline-offset-4 hover:underline">{link.label}</HoverLink>
              <p className="text-xs text-muted-foreground">{link.purpose}</p>
            </li>
          ))}
        </ul>
      </Section>
    </div>
  );
}
