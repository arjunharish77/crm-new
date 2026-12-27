"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { Plus } from "lucide-react";
import { useRouter } from "next/navigation";
import { useAuth } from "@/providers/auth-provider";
import { canUseApplications } from "@/lib/application-access";
import { useModuleEnabled } from "@/components/auth/feature-gate";
import { useUrlState } from "@/hooks/use-url-state";
import { useUrlPaging } from "@/hooks/use-url-paging";
import { useListScrollRestore } from "@/components/records/use-list-url";
import { apiFetch } from "@/lib/api";
import { PageHeader } from "@/components/layout/page-header";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { QueueExportButton } from "@/components/exports/queue-export-button";
import { tableExportRequest } from "@/lib/table-export-keys";
import { DataTable } from "@/components/ui/data-table";
import { ListToolbar } from "@/components/common/list-toolbar";
import { ColumnDef } from "@tanstack/react-table";
import { ErrorState } from "@/components/common/error-state";
import { applicationErrorMessage } from "@/components/applications/fields";
import { CreateApplicationDialog } from "@/components/applications/create-application-dialog";
import { formatWorkspaceDateTime } from "@/lib/date-format";
export default function ApplicationsPage() {
    const { user, isLoading } = useAuth();
    const enabled = useModuleEnabled("PRODUCT_CATALOG");
    const allowed = canUseApplications(user, "read") && enabled;
    const router = useRouter();
    // In the address, so going back from an application shows the same search and page.
    const [search, setSearch] = useUrlState<string>("q", "");
    const { paging, ready, firstPage, changePaging } = useUrlPaging();
    const page = paging.page + 1;
    const [rows, setRows] = useState<any[]>([]),
        [total, setTotal] = useState(0),
        [loading, setLoading] = useState(true),
        [error, setError] = useState(""),
        [attempt, setAttempt] = useState(0),
        [open, setOpen] = useState(false);
    useEffect(() => {
        if (!allowed || !ready) return;
        const controller = new AbortController();
        setLoading(true);
        setError("");
        const timer = setTimeout(
            () =>
                apiFetch<any>(`/applications?search=${encodeURIComponent(search)}&page=${page}`, { signal: controller.signal })
                    .then((result) => {
                        if (!controller.signal.aborted) {
                            setRows(result.data);
                            setTotal(result.total);
                        }
                    })
                    .catch((error) => {
                        if (!controller.signal.aborted) setError(applicationErrorMessage(error));
                    })
                    .finally(() => {
                        if (!controller.signal.aborted) setLoading(false);
                    }),
            200,
        );
        return () => {
            clearTimeout(timer);
            controller.abort();
        };
    }, [allowed, ready, search, page, attempt]);
    useListScrollRestore(!loading && rows.length > 0);
    const columns: ColumnDef<any, any>[] = [
        {
            accessorKey: "applicationNumber",
            header: "Application",
            size: 160,
            cell: ({ row }) => (
                <Link className="font-medium hover:underline" href={"/dashboard/applications/" + row.original.id} onClick={(event) => event.stopPropagation()}>
                    {row.original.applicationNumber}
                </Link>
            ),
        },
        { id: "applicant", header: "Applicant", size: 200, cell: ({ row }) => row.original.applicantName || <span className="text-muted-foreground">Applicant unavailable</span> },
        {
            id: "program",
            header: "Program",
            size: 260,
            cell: ({ row }) => (
                <div className="min-w-0">
                    <div className="truncate">{row.original.programName}</div>
                    <div className="truncate text-xs text-muted-foreground">{row.original.universityName}</div>
                </div>
            ),
        },
        { id: "stage", header: "Stage", size: 160, cell: ({ row }) => (row.original.stageName ? <Badge tone="neutral">{row.original.stageName}</Badge> : "—") },
        { id: "intake", header: "Intake", size: 140, cell: ({ row }) => row.original.intakeName || <span className="text-muted-foreground">—</span> },
        { id: "created", header: "Created", size: 175, cell: ({ row }) => <span className="text-sm text-muted-foreground">{formatWorkspaceDateTime(row.original.createdAt)}</span> },
    ];
    if (isLoading) return <p role="status">Loading applications…</p>;
    if (!allowed)
        return (
            <ErrorState
                kind={enabled ? "permission" : "module"}
                title={enabled ? "You don\u2019t have access to applications" : undefined}
                description={enabled ? "Ask an admin if you need access." : "Applications need the Product catalog module. An admin can turn it on in Settings › Modules."}
            />
        );
    return (
        <div className="min-w-0 space-y-4">
            <PageHeader
                title="Applications"
                description="Track applicants by university, program and intake."
                secondaryActions={<>
                    {canUseApplications(user, "manage") ? (
                        <Button variant="outline" asChild>
                            <Link href="/dashboard/applications/numbering">Numbering rules</Link>
                        </Button>
                    ) : null}
                    <QueueExportButton moduleName="REPORTS" filters={tableExportRequest("APPLICATIONS", { search: search.trim() })} />
                </>}
                primaryAction={canUseApplications(user, "create") ? <Button onClick={() => setOpen(true)}><Plus className="size-4" />Create application</Button> : undefined}
            />
            {/* A table with server paging instead of a card grid (UI/UX plan §5.16). */}
            <DataTable
                storageKey="applications-table"
                data={rows}
                columns={columns}
                loading={loading}
                error={error || null}
                onRetry={() => setAttempt((n) => n + 1)}
                getRowId={(row: any) => row.id}
                onRowClick={(row: any) => router.push("/dashboard/applications/" + row.id)}
                totalItems={total}
                manualPagination
                pageIndex={page - 1}
                pageSize={25}
                pageSizeOptions={[25]}
                onPaginationChange={({ pageIndex }) => changePaging({ pageIndex, pageSize: 25 })}
                toolbarActions={
                    <ListToolbar
                        search={{
                            value: search,
                            onChange: (value) => {
                                setSearch(value);
                                firstPage();
                            },
                            placeholder: "Application number, applicant or program",
                            label: "Search applications",
                            inputId: "application-search",
                        }}
                    />
                }
                mobileCard={(row: any) => (
                    <div className="space-y-1">
                        <div className="flex items-start justify-between gap-2">
                            <span className="font-medium">{row.applicationNumber}</span>
                            {row.stageName ? <Badge tone="neutral">{row.stageName}</Badge> : null}
                        </div>
                        <p className="break-words text-sm">{row.applicantName || "Applicant unavailable"}</p>
                        <p className="break-words text-xs text-muted-foreground">
                            {row.universityName} · {row.programName}
                            {row.intakeName ? " · " + row.intakeName : ""}
                        </p>
                    </div>
                )}
                emptyState={
                    search.trim()
                        ? {
                              kind: "no-match",
                              title: "No applications match",
                              description: "Try another application number, applicant or program.",
                              action: (
                                  <Button variant="outline" onClick={() => setSearch("")}>
                                      Clear search
                                  </Button>
                              ),
                          }
                        : {
                              title: "No applications yet",
                              description: "Applications need a program with an open application stage in the product catalog.",
                          }
                }
            />
            <CreateApplicationDialog open={open} onClose={() => setOpen(false)} />
        </div>
    );
}
