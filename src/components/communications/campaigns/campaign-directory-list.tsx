"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { useRouter } from "next/navigation";
import type { ColumnDef } from "@tanstack/react-table";
import { Megaphone } from "lucide-react";
import { ErrorState } from "@/components/common/error-state";
import { ListToolbar, type QuickFilter } from "@/components/common/list-toolbar";
import { CampaignStatusBadge } from "@/components/communications/campaigns/campaign-list";
import { DataTable } from "@/components/ui/data-table";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useUrlState } from "@/hooks/use-url-state";
import { apiFetch } from "@/lib/api";
import {
  CAMPAIGN_CHANNEL_LABELS, CAMPAIGN_STATUS_GROUPS, audienceTypeLabel, campaignHref,
  type CampaignChannel, type CampaignDirectory, type CampaignStatusGroup, type DirectoryCampaign,
} from "@/lib/campaign-directory";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { formatCount } from "@/lib/display/format";

type StatusFilter = CampaignStatusGroup | "all";
type ChannelFilter = CampaignChannel | "ALL";
const CHANNEL_VALUES: ChannelFilter[] = ["ALL", "EMAIL", "WHATSAPP", "SMS"];
const STATUS_VALUES: StatusFilter[] = ["all", ...CAMPAIGN_STATUS_GROUPS.map((group) => group.value)];

/** Only groups that have campaigns are offered (and the chosen one), each with its number. */
export function statusFilters(counts: Record<string, number>, current: StatusFilter): QuickFilter<StatusFilter>[] {
  const all = Object.values(counts).reduce((sum, n) => sum + n, 0);
  return [
    { value: "all" as StatusFilter, label: "All", count: all },
    ...CAMPAIGN_STATUS_GROUPS.map((group) => ({ value: group.value as StatusFilter, label: group.label, count: group.statuses.reduce((sum, status) => sum + (counts[status] ?? 0), 0) })),
  ].filter((filter) => filter.value === "all" || filter.value === current || filter.count > 0);
}

/** What the date column says: when it was sent, when it is planned, or when it was last changed. */
export function campaignDateText(campaign: Pick<DirectoryCampaign, "sentAt" | "plannedAt" | "repeats" | "updatedAt" | "status">): { label: string; at: string } {
  if (campaign.plannedAt && ["APPROVED", "SCHEDULED"].includes(campaign.status)) return { label: campaign.repeats ? "Repeats, next" : "Planned", at: campaign.plannedAt };
  if (campaign.sentAt) return { label: "Sent", at: campaign.sentAt };
  return { label: "Changed", at: campaign.updatedAt };
}

export function sourceNotice(sources: CampaignDirectory["sources"] | undefined): string | null {
  if (sources?.email === "failed") return "Email campaigns couldn't be loaded, so this list isn't complete.";
  if (sources?.messages === "failed") return "WhatsApp, SMS and older email campaigns couldn't be loaded, so this list isn't complete.";
  return null;
}

function DateText({ campaign }: { campaign: DirectoryCampaign }) {
  const date = campaignDateText(campaign);
  return <>{date.label} {formatWorkspaceDateTime(date.at)}</>;
}

// The one list of campaigns for every channel (owner decision Q3, 23 Dec 2026).
export function CampaignDirectoryList({ newCampaign }: { newCampaign?: React.ReactNode }) {
  const router = useRouter();
  const [search, setSearch] = useUrlState<string>("q", "");
  const [channel, setChannel] = useUrlState<ChannelFilter>("channel", "ALL", { allowed: CHANNEL_VALUES });
  const [status, setStatus] = useUrlState<StatusFilter>("status", "all", { allowed: STATUS_VALUES });
  const [page, setPage] = useState({ pageIndex: 0, pageSize: 25 });
  const [data, setData] = useState<CampaignDirectory | null>(null);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<string | null>(null);
  const request = useRef(0);
  // False until the address has been read, so a shared link asks once, with its filters.
  const [ready, setReady] = useState(false);
  useEffect(() => { setReady(true); }, []);

  const load = useCallback(async () => {
    if (!ready) return;
    const current = ++request.current;
    setLoading(true);
    setFailure(null);
    const params = new URLSearchParams({ page: String(page.pageIndex + 1), pageSize: String(page.pageSize) });
    if (search.trim()) params.set("q", search.trim());
    if (channel !== "ALL") params.set("channel", channel);
    if (status !== "all") params.set("status", status);
    try {
      const result = await apiFetch<CampaignDirectory>(`/communications/campaigns/all?${params}`);
      if (current === request.current) setData(result);
    } catch {
      if (current === request.current) setFailure("The campaigns couldn't be loaded.");
    } finally {
      if (current === request.current) setLoading(false);
    }
  }, [ready, page, search, channel, status]);
  useEffect(() => { void load(); }, [load]);

  const firstPage = () => setPage((current) => ({ ...current, pageIndex: 0 }));
  const columns = useMemo<ColumnDef<DirectoryCampaign, any>[]>(() => [
    {
      accessorKey: "name", header: "Campaign", size: 280, enableSorting: false,
      cell: ({ row }) => (
        <div className="min-w-0">
          <HoverLink href={campaignHref(row.original)} onClick={(event) => event.stopPropagation()} className="block truncate font-medium hover:underline">{row.original.name}</HoverLink>
          {row.original.subject ? <span className="block truncate text-xs text-muted-foreground">{row.original.subject}</span> : null}
        </div>
      ),
    },
    { accessorKey: "channel", header: "Channel", size: 110, enableSorting: false, cell: ({ row }) => CAMPAIGN_CHANNEL_LABELS[row.original.channel] ?? row.original.channel },
    { accessorKey: "status", header: "Status", size: 160, enableSorting: false, cell: ({ row }) => <CampaignStatusBadge status={row.original.status} /> },
    {
      id: "audience", header: "Audience", size: 160, enableSorting: false,
      cell: ({ row }) => <span>{audienceTypeLabel(row.original.audienceType)}{row.original.audience ? <span className="block text-xs text-muted-foreground tabular-nums">{formatCount(row.original.audience)} people</span> : null}</span>,
    },
    { id: "sent", header: () => <span className="block text-right">Sent</span>, size: 90, enableSorting: false, cell: ({ row }) => <span className="block text-right tabular-nums">{row.original.sent ? formatCount(row.original.sent) : "—"}</span> },
    { id: "date", header: "Date", size: 220, enableSorting: false, cell: ({ row }) => <span className="text-muted-foreground"><DateText campaign={row.original} /></span> },
  ], []);

  const filtered = !!search.trim() || channel !== "ALL" || status !== "all";
  const notice = sourceNotice(data?.sources);
  return (
    <div className="min-w-0 space-y-3">
      {notice ? <ErrorState variant="inline" title="Part of the list is missing" description={notice} onRetry={load} /> : null}
      <DataTable exportName="Campaigns"
        storageKey="campaigns-table"
        data={data?.campaigns ?? []}
        columns={columns}
        loading={loading}
        error={failure}
        onRetry={load}
        getRowId={(row) => row.id}
        onRowClick={(row) => router.push(campaignHref(row))}
        manualPagination
        totalItems={data?.total ?? 0}
        pageIndex={page.pageIndex}
        pageSize={page.pageSize}
        onPaginationChange={setPage}
        toolbarActions={(
          <ListToolbar
            search={{ value: search, onChange: (value) => { setSearch(value); firstPage(); }, placeholder: "Search campaigns", label: "Search campaigns" }}
            quickFilters={statusFilters(data?.statusCounts ?? {}, status)}
            quickFilter={status}
            onQuickFilterChange={(value) => { setStatus(value); firstPage(); }}
            actions={(
              <Select value={channel} onValueChange={(value) => { setChannel(value as ChannelFilter); firstPage(); }}>
                <SelectTrigger size="sm" className="w-36" aria-label="Channel"><SelectValue /></SelectTrigger>
                <SelectContent>{CHANNEL_VALUES.map((value) => <SelectItem key={value} value={value}>{value === "ALL" ? "All channels" : CAMPAIGN_CHANNEL_LABELS[value]}</SelectItem>)}</SelectContent>
              </Select>
            )}
          />
        )}
        mobileCard={(campaign) => (
          <div className="space-y-1">
            <div className="flex items-start justify-between gap-2"><span className="min-w-0 break-words font-medium">{campaign.name}</span><CampaignStatusBadge status={campaign.status} /></div>
            <p className="text-sm text-muted-foreground">
              {CAMPAIGN_CHANNEL_LABELS[campaign.channel]} · {audienceTypeLabel(campaign.audienceType)}
              {campaign.audience ? ` · ${formatCount(campaign.audience)} people` : ""}{campaign.sent ? ` · ${formatCount(campaign.sent)} sent` : ""}
            </p>
            <p className="text-xs text-muted-foreground"><DateText campaign={campaign} /></p>
          </div>
        )}
        emptyState={filtered
          ? { title: "No campaigns match", description: "Try another search, status or channel.", kind: "no-match" }
          : { icon: <Megaphone />, title: "No campaigns yet", description: newCampaign ? "Create one to reach a list of leads by email, WhatsApp or SMS." : "Campaigns appear here when someone creates one.", action: newCampaign }}
      />
    </div>
  );
}
