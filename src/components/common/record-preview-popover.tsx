"use client";

// Gap checklist Module 10's "detail-page productivity shell" item, "compact related-record
// previews" -- distinct from the pre-existing `RecordPreview` (a full side Sheet, Lead-only,
// wired into the Leads LIST page's own "quick view" action). This is deliberately smaller: a
// click-triggered popover (this design system has no hover-card primitive, and hover has no
// touch-device equivalent anyway) for wrapping a BARE related-record mention that today has no
// link or preview at all -- e.g. Tasks' "Lead: {name}" / "Opportunity: {title}" plain text.
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ExternalLink, Loader2 } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Badge } from "@/components/ui/badge";
import { LeadStatusBadge } from "@/components/leads/lead-status";
import { Button } from "@/components/ui/button";
import { apiFetch } from "@/lib/api";
import { formatCurrency } from "@/lib/utils";

type PreviewEntityType = "lead" | "opportunity";

const PAGE_PATHS: Record<PreviewEntityType, string> = {
  lead: "/dashboard/leads",
  opportunity: "/dashboard/opportunities",
};

const API_PATHS: Record<PreviewEntityType, string> = {
  lead: "/leads",
  opportunity: "/opportunities",
};

function RecordPreviewContent({
  entityType,
  entityId,
  children,
}: {
  entityType: PreviewEntityType;
  entityId: string;
  children: React.ReactNode;
}) {
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState(false);

  const requestRef = useRef<AbortController | null>(null);
  useEffect(() => () => requestRef.current?.abort(), []);
  const load = () => {
    if (loaded || loading) return;
    const controller = new AbortController();
    requestRef.current = controller;
    setLoading(true);
    setError(false);
    apiFetch(`${API_PATHS[entityType]}/${entityId}`, { signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return;
        if (!result) {
          setError(true);
          return;
        }
        setData(result);
        setLoaded(true);
      })
      .catch(() => { if (!controller.signal.aborted) setError(true); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
  };

  return (
    <Popover onOpenChange={(open) => { if (open) load(); }}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      {/* The pop-up is drawn elsewhere on the page, but its clicks still reach the table row it was
          opened from, which opened the row's own editor on top. */}
      <PopoverContent onClick={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()} aria-label={`${entityType === "lead" ? "Lead" : "Opportunity"} preview`} className="w-72 max-w-[calc(100dvw-2rem)] max-h-[var(--radix-popover-content-available-height)] overflow-y-auto break-words" align="start">
        {loading ? (
          <div className="flex items-center justify-center py-4">
            <Loader2 className="size-4 animate-spin text-muted-foreground" />
          </div>
        ) : error || !data ? (
          <div className="space-y-2"><p role="alert" className="text-sm text-muted-foreground">Failed to load preview.</p><Button variant="outline" size="sm" onClick={load}>Try again</Button></div>
        ) : entityType === "lead" ? (
          <div className="space-y-1.5">
            <p className="font-bold leading-tight">{data.name}</p>
            <LeadStatusBadge value={data.status} />
            <p className="text-xs text-muted-foreground">{data.email || "No email"}</p>
            <p className="text-xs text-muted-foreground">{data.company || "No company"}</p>
            <p className="text-xs text-muted-foreground">Score: {data.score ?? 0}</p>
            <Button asChild size="sm" variant="outline" className="mt-2 w-full">
              <Link href={`${PAGE_PATHS.lead}/${data.id}`}>
                <ExternalLink className="size-3.5" />
                Open lead
              </Link>
            </Button>
          </div>
        ) : (
          <div className="space-y-1.5">
            <p className="font-bold leading-tight">{data.title}</p>
            {data.stage?.label || data.stage?.name ? <Badge variant="outline" className="text-xs">{data.stage.label || data.stage.name}</Badge> : null}
            <p className="text-xs text-muted-foreground">{formatCurrency(data.amount ?? 0)}</p>
            <Button asChild size="sm" variant="outline" className="mt-2 w-full">
              <Link href={`${PAGE_PATHS.opportunity}/${data.id}`}>
                <ExternalLink className="size-3.5" />
                Open opportunity
              </Link>
            </Button>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

export function RecordPreviewPopover(props: { entityType: PreviewEntityType; entityId: string; children: React.ReactNode }) {
  return <RecordPreviewContent key={`${props.entityType}:${props.entityId}`} {...props} />;
}
