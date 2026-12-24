"use client";

import { useId, useState } from "react";
import { ChevronDown, History } from "lucide-react";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { RecordHistory } from "@/components/governance/record-history";

// The change history of a page without a History tab (cases, applications): closed until asked for,
// and only then loaded.
export function HistoryCard({ entityType, entityId, refreshKey }: { entityType: "CASE" | "APPLICATION"; entityId: string; refreshKey?: number | string }) {
    const [open, setOpen] = useState(false);
    const panel = useId();
    return (
        <Card className="min-w-0 gap-3 p-4">
            <h2>
                <button type="button" aria-expanded={open} aria-controls={panel} onClick={() => setOpen((current) => !current)} className="flex w-full items-center justify-between gap-2 rounded-sm text-left text-sm font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                    <span className="flex items-center gap-2"><History className="size-4 text-muted-foreground" aria-hidden />Change history</span>
                    <ChevronDown className={cn("size-4 text-muted-foreground transition-transform", open && "rotate-180")} aria-hidden />
                </button>
            </h2>
            <div id={panel} hidden={!open}>{open ? <RecordHistory key={refreshKey} entityType={entityType} entityId={entityId} /> : null}</div>
        </Card>
    );
}
