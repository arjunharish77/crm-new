"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { apiFetch } from "@/lib/api";
import { PageHeader } from "@/components/layout/page-header";
import { Button } from "@/components/ui/button";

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
  return <div className="space-y-5">
    <PageHeader title="Phone numbers needing review" description="Existing numbers that could not be validated. Open a lead and confirm its country and number; saving a valid phone clears the flag." />
    <Link href="/dashboard/settings/workspace" className="text-sm text-primary hover:underline">Back to workspace settings</Link>
    {error ? <div role="alert">{error} <Button variant="outline" onClick={() => setAttempt(value => value + 1)}>Retry</Button></div> : !data ? <p role="status">Loading numbers…</p> : data.rows.length === 0 ? <p>No phone numbers need review on this page.</p> : <div className="overflow-x-auto rounded-lg border"><table className="w-full text-left text-sm"><thead><tr className="border-b"><th className="p-3">Lead</th><th className="p-3">Saved phone</th><th className="p-3">Issue</th></tr></thead><tbody>{data.rows.map(row => <tr key={row.id} className="border-b last:border-0"><td className="p-3"><Link className="text-primary hover:underline" href={`/dashboard/leads/${row.id}`}>{row.name}</Link></td><td className="p-3 break-all">{row.phone}</td><td className="p-3">{row.phoneReviewReason}</td></tr>)}</tbody></table></div>}
    <div className="flex gap-2">{after && <Button variant="outline" onClick={() => setAfter("")}>First page</Button>}{data?.next && <Button variant="outline" onClick={() => setAfter(data.next!)}>Next page</Button>}</div>
  </div>;
}
