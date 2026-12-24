"use client";

import { useCallback, useEffect, useState } from "react";
import { CalendarDays, Plus } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { PageHeader } from "@/components/layout/page-header";
import { PageTabs, usePageTab } from "@/components/common/page-tabs";
import { ErrorState } from "@/components/common/error-state";
import { EmptyState } from "@/components/common/empty-state";
import { TableSkeleton } from "@/components/common/skeletons";
import { Button } from "@/components/ui/button";
import { CampaignDirectoryList } from "@/components/communications/campaigns/campaign-directory-list";
import { CampaignCalendar } from "@/components/communications/campaigns/campaign-list";
import { NewCampaignDialog } from "@/components/communications/campaigns/new-campaign-dialog";
import { apiProblem, type CalendarView } from "@/components/communications/campaigns/types";
import { CAMPAIGN_ACCESS_HELP, useCampaignAccess } from "@/components/communications/campaigns/use-campaign-access";
import { EmailSetupStrip } from "@/components/communications/setup/email-setup-strip";
import { newCampaignOptions } from "@/lib/navigation-access";

// Communications › Campaigns: every campaign of every channel in one list (owner decision Q3, 23 Dec
// 2026), and the calendar of planned and past email sends (WP-3E). Rows open the page of their own kind.
const TABS = [{ value: "list", label: "All campaigns" }, { value: "calendar", label: "Email calendar" }] as const;

export default function CampaignsPage() {
  const { access, loaded } = useCampaignAccess();
  const [tab, setTab] = usePageTab(TABS, "list");
  const [choosing, setChoosing] = useState(false);
  const [calendar, setCalendar] = useState<CalendarView | null>(null);
  const [calendarProblem, setCalendarProblem] = useState<string | null>(null);
  const current = access.email ? tab : "list";

  const loadCalendar = useCallback(async () => {
    setCalendarProblem(null);
    try {
      setCalendar(await apiFetch<CalendarView>("/communications/campaigns/calendar"));
    } catch (error) {
      setCalendarProblem(apiProblem(error, "The calendar couldn't be loaded.").message);
    }
  }, []);
  useEffect(() => { if (loaded && current === "calendar" && !calendar) void loadCalendar(); }, [loaded, current, calendar, loadCalendar]);

  const canCreate = loaded && newCampaignOptions(access).length > 0;
  const newCampaign = canCreate ? <Button onClick={() => setChoosing(true)}><Plus className="size-4" aria-hidden />New campaign</Button> : undefined;
  if (!loaded) return <div className="min-w-0"><PageHeader title="Campaigns" /><TableSkeleton rows={4} columns={5} /></div>;
  if (!access.view) return <div className="min-w-0"><PageHeader title="Campaigns" /><ErrorState kind="permission" description={CAMPAIGN_ACCESS_HELP.view} /></div>;
  return (
    <div className="min-w-0 space-y-4">
      <PageHeader title="Campaigns" description="Email, WhatsApp and SMS campaigns to a list of people." primaryAction={newCampaign} />
      {access.email ? <EmailSetupStrip /> : null}
      {access.email ? <PageTabs tabs={TABS} value={current} onChange={setTab} label="Campaign views" /> : null}
      <div role={access.email ? "tabpanel" : undefined} aria-labelledby={access.email ? `tab-${current}` : undefined} className="min-w-0">
        {current === "list" ? <CampaignDirectoryList newCampaign={newCampaign} />
          : calendarProblem ? <ErrorState description={calendarProblem} onRetry={loadCalendar} />
            : !calendar ? <TableSkeleton rows={4} columns={1} hasToolbar={false} />
              : calendar.occurrences.length === 0 ? <EmptyState icon={<CalendarDays />} title="Nothing planned in the next 31 days" description="Scheduled email campaigns and their sends appear here." />
                : <CampaignCalendar entries={calendar.occurrences} timeZone={calendar.timeZone} truncated={calendar.truncated} />}
      </div>
      <NewCampaignDialog open={choosing} onClose={() => setChoosing(false)} access={access} />
    </div>
  );
}
