"use client";

// "What did I do?": the signed-in person's own entries from the workspace audit log, in words.
import { useMemo, useState } from "react";
import { SegmentedControl } from "@/components/common/page-tabs";
import { AuditLogTable, useAuditPage } from "@/components/audit/audit-log-table";
import { workspaceDayStart } from "@/lib/date-format";
import { useRecordAccess } from "@/hooks/use-record-access";
import { useAuth } from "@/providers/auth-provider";

type Range = "today" | "week" | "month";
const RANGES: ReadonlyArray<{ value: Range; label: string; days: number }> = [
  { value: "today", label: "Today", days: 0 },
  { value: "week", label: "Last 7 days", days: -6 },
  { value: "month", label: "Last 30 days", days: -29 },
];

export function MyActivityTab() {
  const { user } = useAuth();
  const { can } = useRecordAccess();
  const [range, setRange] = useState<Range>("today");
  const [paging, setPaging] = useState({ pageIndex: 0, pageSize: 25 });
  const query = useMemo(() => {
    const days = RANGES.find((item) => item.value === range)?.days ?? 0;
    return new URLSearchParams({ userId: "me", dateFrom: workspaceDayStart({ days }).toISOString() }).toString();
  }, [range]);
  const page = useAuditPage(query, paging.pageIndex, paging.pageSize);

  return (
    <AuditLogTable
      page={page}
      {...paging}
      onPaginationChange={setPaging}
      isAdmin={!!(user?.isTenantAdmin || user?.isPlatformAdmin)}
      showActor={false}
      storageKey="my-activity"
      exportName={can("leads", "export") ? "My activity" : undefined}
      toolbar={<SegmentedControl label="Period" options={RANGES} value={range} onChange={(next) => { setRange(next); setPaging((current) => ({ ...current, pageIndex: 0 })); }} />}
      emptyTitle={range === "today" ? "Nothing changed yet today" : "Nothing changed in this period"}
      emptyDescription="Records you create, edit, export or delete show here."
    />
  );
}
