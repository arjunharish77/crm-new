"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Mail, Plus } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { PageHeader } from "@/components/layout/page-header";
import { PageTabs, usePageTab } from "@/components/common/page-tabs";
import { ErrorState } from "@/components/common/error-state";
import { EmptyState } from "@/components/common/empty-state";
import { TableSkeleton } from "@/components/common/skeletons";
import { Button } from "@/components/ui/button";
import { CampaignCalendar, CampaignList } from "@/components/communications/campaigns/campaign-list";
import { CAMPAIGNS_PATH, apiProblem, type CalendarView, type CampaignView } from "@/components/communications/campaigns/types";
import { EmailSetupStrip } from "@/components/communications/setup/email-setup-strip";

// Communications › Campaigns (P3 WP-3O): the workspace's email campaigns on the Communications engine and
// the calendar of planned and past sends (WP-3E). SMS and WhatsApp campaigns and Journeys stay on the
// Marketing page (P3-Q17). Reading needs "Email campaigns: Manage" or "Approve"; creating needs Manage.
const TABS = [{ value: "list", label: "Campaigns" }, { value: "calendar", label: "Calendar" }] as const;

export default function EmailCampaignsPage() {
  const [tab, setTab] = usePageTab(TABS, "list");
  const [campaigns, setCampaigns] = useState<CampaignView[] | null>(null);
  const [rights, setRights] = useState<{ manage: boolean; approve: boolean } | null>(null);
  const [calendar, setCalendar] = useState<CalendarView | null>(null);
  const [problem, setProblem] = useState<{ kind: "error" | "permission" | "module"; message: string } | null>(null);

  const load = useCallback(async () => {
    setProblem(null);
    try {
      const data = await apiFetch<{ campaigns: CampaignView[]; rights: { manage: boolean; approve: boolean } }>("/communications/campaigns");
      setCampaigns(data.campaigns);
      setRights(data.rights);
    } catch (error) {
      const read = apiProblem(error, "Email campaigns couldn't be loaded.");
      const status = (error as { status?: number })?.status;
      setProblem({ kind: read.code === "FEATURE_DISABLED" || read.code === "MODULE_DISABLED" ? "module" : status === 403 ? "permission" : "error", message: read.message });
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const loadCalendar = useCallback(async () => {
    try {
      setCalendar(await apiFetch<CalendarView>("/communications/campaigns/calendar"));
    } catch (error) {
      setCalendar({ timeZone: "", occurrences: [], truncated: false });
      setProblem({ kind: "error", message: apiProblem(error, "The calendar couldn't be loaded.").message });
    }
  }, []);
  useEffect(() => { if (tab === "calendar" && !calendar) void loadCalendar(); }, [tab, calendar, loadCalendar]);

  const header = (
    <PageHeader
      title="Email campaigns"
      description="Compose, review, schedule and follow email campaigns. SMS and WhatsApp campaigns and Journeys are on the Marketing page."
      primaryAction={rights?.manage ? <Button asChild><Link href={`${CAMPAIGNS_PATH}/new`}><Plus className="size-4" aria-hidden />New campaign</Link></Button> : undefined}
    />
  );
  if (problem && !campaigns) {
    return <div className="min-w-0 space-y-4">{header}<ErrorState kind={problem.kind} description={problem.message} onRetry={problem.kind === "error" ? load : undefined} /></div>;
  }
  return (
    <div className="min-w-0 space-y-4">
      {header}
      <EmailSetupStrip />
      <PageTabs tabs={TABS} value={tab} onChange={setTab} label="Email campaign views" />
      <div role="tabpanel" aria-labelledby={`tab-${tab}`} className="min-w-0">
        {tab === "list" ? (
          !campaigns ? <TableSkeleton rows={4} columns={4} hasToolbar={false} />
            : campaigns.length === 0 ? (
              <EmptyState icon={<Mail />} title="No email campaigns yet" description={rights?.manage ? "Create one: pick a template, a sender and an audience, then check the estimate before you submit." : "Campaigns appear here when someone creates one."}
                action={rights?.manage ? <Button asChild><Link href={`${CAMPAIGNS_PATH}/new`}>New campaign</Link></Button> : undefined} />
            ) : <CampaignList campaigns={campaigns} />
        ) : !calendar ? <TableSkeleton rows={4} columns={1} hasToolbar={false} />
          : calendar.occurrences.length === 0 ? <EmptyState icon={<Mail />} title="Nothing planned in the next 31 days" description="Scheduled campaigns and their sends appear here." />
            : <CampaignCalendar entries={calendar.occurrences} timeZone={calendar.timeZone} truncated={calendar.truncated} />}
      </div>
    </div>
  );
}
