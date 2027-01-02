"use client";
import { useEffect, useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { apiFetch } from "@/lib/api";
import { PageHeader } from "@/components/layout/page-header";
import { PhoneOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { TableSkeleton } from "@/components/common/skeletons";

type Row = { id: string; name: string; phone: string; phoneReviewReason: string };
export default function PhoneReviewPage() {
  const [data, setData] = useState<{ rows: Row[]; next: string | null } | null>(null);
  const [after, setAfter] = useState("");
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    setData(null); setError("");
    const controller = new AbortController();
    apiFetch(`/settings/phone/review?after=${encodeURIComponent(after)}`, { signal: controller.signal }).then(setData).catch(error => { if (!controller.signal.aborted) setError(error.message); });
    return () => controller.abort();
  }, [after, attempt]);
  return <div className="min-w-0">
    <PageHeader title="Phone numbers needing review" description="Saved numbers that could not be checked. Open the lead and confirm its country and number; saving a valid phone clears it from this list." backHref="/dashboard/settings/workspace" backLabel="Workspace profile" />
    {error ? <ErrorState variant="inline" description={error} onRetry={() => setAttempt(value => value + 1)} />
      : !data ? <TableSkeleton rows={5} columns={3} hasToolbar={false} />
      : data.rows.length === 0 ? <EmptyState icon={<PhoneOff />} title={after ? "No more numbers on this page" : "No phone numbers need review"} description={after ? undefined : "Every saved number has a valid country and number."} />
      : <div className="overflow-hidden rounded-xl border bg-card">
          <Table data-phone-cards>
            <TableHeader><TableRow><TableHead>Lead</TableHead><TableHead>Saved phone</TableHead><TableHead>Problem</TableHead></TableRow></TableHeader>
            <TableBody autoPage={false}>{data.rows.map(row => <TableRow key={row.id}>
              <TableCell className="max-w-[20rem] whitespace-normal"><HoverLink className="break-words font-medium text-primary hover:underline" href={`/dashboard/leads/${row.id}`}>{row.name}</HoverLink></TableCell>
              <TableCell data-label="Saved phone" className="break-all">{row.phone}</TableCell>
              <TableCell data-label="Problem" className="max-w-[28rem] whitespace-normal">{row.phoneReviewReason}</TableCell>
            </TableRow>)}</TableBody>
          </Table>
        </div>}
    {after || data?.next ? <div className="mt-3 flex justify-end gap-2">{after && <Button variant="outline" size="sm" onClick={() => setAfter("")}>First page</Button>}{data?.next && <Button variant="outline" size="sm" onClick={() => setAfter(data.next!)}>Next page</Button>}</div> : null}
  </div>;
}
