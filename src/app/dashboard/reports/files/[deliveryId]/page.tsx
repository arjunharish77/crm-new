"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";
import { Download } from "lucide-react";
import { ErrorState } from "@/components/common/error-state";
import { PageHeader } from "@/components/layout/page-header";
import { PAGE_NARROW } from "@/components/layout/page-width";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime } from "@/lib/date-format";

type ReportFile = { name: string; filename: string; expiresAt: string | null };

// Where the link in a scheduled report's email leads (owner, 24 Dec 2026: the file opens only for the
// person who set the report up, signed in). The download starts by itself; the button repeats it.
export default function ReportFilePage() {
    const { deliveryId } = useParams<{ deliveryId: string }>();
    const [file, setFile] = useState<ReportFile | null>(null);
    const [problem, setProblem] = useState<string | null>(null);
    const started = useRef(false);
    const link = useRef<HTMLAnchorElement>(null);
    const download = `/api/reports/deliveries/${encodeURIComponent(deliveryId)}/download`;

    const load = useCallback(async () => {
        setProblem(null);
        try {
            setFile(await apiFetch<ReportFile>(`/reports/deliveries/${encodeURIComponent(deliveryId)}`));
        } catch (error: any) {
            setProblem(error?.message || "The file couldn't be opened.");
        }
    }, [deliveryId]);

    useEffect(() => { void load(); }, [load]);
    useEffect(() => {
        if (!file || started.current) return;
        started.current = true;
        link.current?.click();
    }, [file]);

    return (
        <div className={PAGE_NARROW}>
            <PageHeader title={file?.name ?? "Report file"} description={file ? "Your scheduled report, as a file." : undefined} backHref="/dashboard/reports/schedules" backLabel="Report schedules" />
            {problem ? <ErrorState title="This file can't be opened" description={problem} onRetry={() => void load()} />
                : !file ? <Skeleton className="h-24 rounded-xl" />
                    : (
                        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-card p-4">
                            <div className="min-w-0 flex-1 basis-60 space-y-1 text-sm">
                                <p className="break-words font-medium">{file.filename}</p>
                                <p className="text-muted-foreground">The download starts by itself.{file.expiresAt ? ` The file is kept until ${formatWorkspaceDateTime(file.expiresAt)}.` : ""}</p>
                            </div>
                            <Button asChild><a ref={link} href={download}><Download className="size-4" />Download</a></Button>
                        </div>
                    )}
        </div>
    );
}
