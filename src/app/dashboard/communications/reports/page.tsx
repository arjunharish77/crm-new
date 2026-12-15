"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { BarChart3 } from "lucide-react";
import { useAuth } from "@/providers/auth-provider";
import { PageHeader } from "@/components/layout/page-header";
import { Section } from "@/components/common/section";
import { EmptyState } from "@/components/common/empty-state";
import { Input } from "@/components/ui/input";
import { AnalyticsDataset } from "@/components/communications/campaigns/analytics-dataset";
import { SELECT_CLASS } from "@/components/communications/campaigns/audience-picker";
import { useCommunicationsAccess } from "@/hooks/use-communications-access";
import { actionUsable } from "@/lib/communications-navigation";
import { EMAIL_REPORT_DATASETS, EMAIL_REPORT_KEYS } from "@/lib/communication-reports/datasets";

// Communications › Reports (P3 WP-3O). Two sets, each with its own access rule:
//  - the workspace email reports (P2 WP-M: messages, delivery, credits, suppressions incl. Do not Email),
//    opened in the Reports library viewer (Reports read right; credits and suppressions: workspace admins);
//  - campaign analytics (P3 WP-3L datasets: summary, sends, versions, links, attributed conversions, and
//    credits and cost for workspace admins), shown here with their caveats and an audited CSV download.
const CAMPAIGN_DATASETS: Array<{ key: string; title: string; admin?: boolean }> = [
  { key: "comm_campaign_summary", title: "Campaigns: summary" },
  { key: "comm_campaign_runs", title: "Campaigns: sends" },
  { key: "comm_campaign_variants", title: "Campaigns: A/B versions" },
  { key: "comm_campaign_links", title: "Campaigns: links" },
  { key: "comm_campaign_attribution", title: "Campaigns: attributed conversions (attributed, not caused)" },
  { key: "comm_campaign_financial", title: "Campaigns: credits and cost", admin: true },
];

function isoDate(date: Date) {
  return date.toISOString().slice(0, 10);
}

export default function CommunicationsReportsPage() {
  const { user } = useAuth();
  const isAdmin = !!(user as { isTenantAdmin?: boolean } | null)?.isTenantAdmin;
  const { access, entitlements, loaded } = useCommunicationsAccess();
  const canEmailReports = actionUsable(entitlements, "communication.report.export");
  const datasets = CAMPAIGN_DATASETS.filter((item) => !item.admin || isAdmin);
  const [datasetKey, setDatasetKey] = useState(datasets[0].key);
  const [from, setFrom] = useState(() => isoDate(new Date(Date.now() - 29 * 86_400_000)));
  const [to, setTo] = useState(() => isoDate(new Date()));
  const params = useMemo(() => ({ from, to }), [from, to]);
  const chosen = datasets.find((item) => item.key === datasetKey) ?? datasets[0];

  return (
    <div className="min-w-0 space-y-4">
      <PageHeader title="Email reports" description="How workspace email is delivered and used, and how campaigns performed. Opens are estimates; conversions are attributed, not caused." />
      {loaded && !canEmailReports && !access.campaigns ? <EmptyState icon={<BarChart3 />} title="No email reports for you here" description="Email reports need the Reports right; campaign analytics need an email campaign right." /> : null}
      {canEmailReports ? (
        <Section title="Workspace email" layout="split" description="Every email the workspace sent through Unnatify. Opens in the Reports library, where you can group, schedule and export it.">
          <ul className="divide-y rounded-xl border bg-card">
            {EMAIL_REPORT_KEYS.filter((key) => EMAIL_REPORT_DATASETS[key].access !== "ADMIN" || isAdmin).map((key) => (
              <li key={key} className="p-3">
                <Link href={`/dashboard/reports/standard/${key}`} className="text-sm font-medium underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{EMAIL_REPORT_DATASETS[key].label}</Link>
                <p className="text-xs text-muted-foreground">{EMAIL_REPORT_DATASETS[key].description}</p>
              </li>
            ))}
          </ul>
        </Section>
      ) : null}
      {access.campaigns ? (
        <Section title="Campaign analytics" layout="stacked" description="By the day each email was sent, in the workspace time zone. N/A means not measured, never zero.">
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1.5">
              <label htmlFor="report-dataset" className="text-xs font-medium">Report</label>
              <select id="report-dataset" className={SELECT_CLASS} value={chosen.key} onChange={(event) => setDatasetKey(event.target.value)}>
                {datasets.map((item) => <option key={item.key} value={item.key}>{item.title}</option>)}
              </select>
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
          <AnalyticsDataset key={`${chosen.key}:${from}:${to}`} datasetKey={chosen.key} title={chosen.title} params={params} />
        </Section>
      ) : null}
    </div>
  );
}
