"use client";

import { useMemo, useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { BarChart3 } from "lucide-react";
import { useAuth } from "@/providers/auth-provider";
import { PageHeader } from "@/components/layout/page-header";
import { Section } from "@/components/common/section";
import { EmptyState } from "@/components/common/empty-state";
import { Input } from "@/components/ui/input";
import { AnalyticsDataset } from "@/components/communications/campaigns/analytics-dataset";
import { CampaignOverview } from "@/components/communications/campaigns/campaign-overview";
import { OptionSelect } from "@/components/communications/shared/option-select";
import { getDisplaySettings } from "@/lib/date-format";
import { useCommunicationsAccess } from "@/hooks/use-communications-access";
import { actionUsable } from "@/lib/communications-navigation";
import { canOpenInbuiltReport } from "@/lib/report-catalog";
import { EMAIL_REPORT_DATASETS, EMAIL_REPORT_KEYS } from "@/lib/communication-reports/datasets";

// Communications › Reports (P3 WP-3O). Two sets, each with its own access rule:
//  - the workspace email reports (P2 WP-M: messages, delivery, credits, suppressions incl. Do not Email),
//    opened in the Reports library viewer (Reports read right; credits and suppressions: workspace admins);
//  - campaign analytics (P3 WP-3L datasets: summary, sends, versions, links, attributed conversions, and
//    credits and cost for workspace admins), shown here with their caveats and an audited CSV download.
// `columns`: the ones a wide table starts with; "Show all columns" brings the rest.
const CAMPAIGN_DATASETS: Array<{ key: string; title: string; admin?: boolean; columns?: string[] }> = [
  { key: "comm_campaign_summary", title: "Campaign results", columns: ["campaignName", "delivered", "deliveryRate", "bounced", "openRateEstimate", "clicksUnique", "clickRate", "attributedConversions"] },
  { key: "comm_campaign_daily", title: "Results by day" },
  { key: "comm_campaign_runs", title: "Sends", columns: ["campaignName", "runKind", "runStatus", "startedAt", "dispatched", "delivered", "openRateEstimate", "clickRate", "attributedConversions"] },
  { key: "comm_campaign_variants", title: "A/B versions", columns: ["campaignName", "comparison", "variantKey", "assigned", "delivered", "openRateEstimate", "clickRate", "attributedConversions"] },
  { key: "comm_campaign_links", title: "Links clicked", columns: ["campaignName", "label", "url", "clicksUnique", "clicksHumanUnique", "attributedConversions"] },
  { key: "comm_campaign_attribution", title: "Conversions after an email" },
  { key: "comm_campaign_financial", title: "Credits and cost", admin: true },
];

// UI audit 2026-12-16: RE-01 the default range is in the workspace time zone (toISOString() is UTC, so
// around midnight in IST "To" could be yesterday); RE-03 the shared Select.
function isoDate(date: Date, timeZone: string) {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}

export default function CommunicationsReportsPage() {
  const { user } = useAuth();
  const isAdmin = !!(user as { isTenantAdmin?: boolean } | null)?.isTenantAdmin;
  const { access, entitlements, loaded } = useCommunicationsAccess();
  const canEmailReports = actionUsable(entitlements, "communication.report.export");
  const emailReports = canEmailReports ? EMAIL_REPORT_KEYS.filter((key) => canOpenInbuiltReport(user, key)) : [];
  const datasets = CAMPAIGN_DATASETS.filter((item) => !item.admin || isAdmin);
  const [datasetKey, setDatasetKey] = useState(datasets[0].key);
  const [from, setFrom] = useState(() => isoDate(new Date(Date.now() - 29 * 86_400_000), getDisplaySettings().timezone));
  const [to, setTo] = useState(() => isoDate(new Date(), getDisplaySettings().timezone));
  const params = useMemo(() => ({ from, to }), [from, to]);
  const chosen = datasets.find((item) => item.key === datasetKey) ?? datasets[0];

  return (
    <div className="min-w-0 space-y-4">
      <PageHeader title="Email reports" description="How your email is delivered, and how campaigns performed." />
      {loaded && !emailReports.length && !access.campaigns ? <EmptyState icon={<BarChart3 />} title="No email reports for you here" description="Ask an admin for access to Reports or to email campaigns." /> : null}
      {emailReports.length ? (
        <Section title="Workspace email" layout="stacked" description="Every email this workspace sent. Each opens as a report you can export.">
          {/* Side by side: four short links don't need a column of their own height (owner, 24 Dec 2026). */}
          <ul className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
            {emailReports.map((key) => (
              <li key={key} className="relative min-w-0 rounded-lg border bg-card px-3 py-2 transition-colors focus-within:ring-2 focus-within:ring-ring hover:bg-muted">
                <HoverLink href={`/dashboard/reports/standard/${key}`} className="block text-sm font-medium after:absolute after:inset-0 after:rounded-lg focus-visible:outline-none">{EMAIL_REPORT_DATASETS[key].label}</HoverLink>
                <p className="text-xs text-muted-foreground">{EMAIL_REPORT_DATASETS[key].description}</p>
              </li>
            ))}
          </ul>
        </Section>
      ) : null}
      {access.campaigns ? (
        <Section title="Campaigns" layout="stacked" description="By the day each email was sent. Opens are estimates. A conversion followed an email; the email may not have caused it.">
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1.5">
              <label htmlFor="report-dataset" className="text-xs font-medium">Report</label>
              <OptionSelect id="report-dataset" value={chosen.key} onValueChange={setDatasetKey} options={datasets.map((item) => ({ value: item.key, label: item.title }))} />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="report-from" className="text-xs font-medium">From</label>
              <Input id="report-from" type="date" value={from} max={to} onChange={(event) => event.target.value && setFrom(event.target.value)} />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="report-to" className="text-xs font-medium">To</label>
              <Input id="report-to" type="date" value={to} min={from} onChange={(event) => event.target.value && setTo(event.target.value)} />
            </div>
          </div>
          {/* RE-04 (21 Dec 2026): headline numbers and the daily trend for the chosen dates, above the report table. */}
          <CampaignOverview params={params} title="All campaigns in these dates" />
          <AnalyticsDataset key={`${chosen.key}:${from}:${to}`} datasetKey={chosen.key} title={chosen.title} params={params} columns={chosen.columns} />
        </Section>
      ) : null}
    </div>
  );
}
