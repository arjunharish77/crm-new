"use client";
import { useEffect, useMemo, useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { FileUp, Filter as FilterIcon, Plus, Tag, UserCog } from "lucide-react";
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
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { APPLICATION_SHOW, MINE, NO_OWNER, type ApplicationShow } from "@/lib/application-list";
import { ColumnDef } from "@tanstack/react-table";
import { ErrorState } from "@/components/common/error-state";
import { CLOSED_LEAD } from "@/lib/closed-links";
import { applicationErrorMessage } from "@/components/applications/fields";
import { SelectionBar } from "@/components/common/selection-bar";
import { BulkApplicationsDialog } from "@/components/applications/bulk-applications-dialog";
import { fetchMatchingIds } from "@/lib/bulk-selection";
import { CreateApplicationDialog } from "@/components/applications/create-application-dialog";
import { ImportApplicationsDialog } from "@/components/applications/import-applications-dialog";
import { formatWorkspaceDate, formatWorkspaceDateTime } from "@/lib/date-format";
import { buildCustomFieldColumns, customFieldColumnsHidden, customFieldFilterFields, useCustomFieldDefinitions } from "@/components/common/custom-field-columns";
import { AdvancedFilterDrawer, type FilterGroup } from "@/components/filters/advanced-filter-drawer";
import { chipsFromGroups, groupsToQuery, parseGroups } from "@/lib/filter-groups";
import { fieldPermissionMap } from "@/lib/field-permission-map";
import type { ApplicationFormField } from "@/components/applications/application-field-inputs";
import type { FilterField } from "@/types/filters";
const ALL = "ALL";
const SHOWN = APPLICATION_SHOW.map((item) => item.value);
const noApplicant = (row: { leadClosed?: boolean }) => (row.leadClosed ? CLOSED_LEAD : "Applicant unavailable");

export default function ApplicationsPage() {
    const { user, isLoading } = useAuth();
    const enabled = useModuleEnabled("PRODUCT_CATALOG");
    const allowed = canUseApplications(user, "read") && enabled;
    const router = useRouter();
    // In the address, so going back from an application shows the same search and page.
    const [search, setSearch] = useUrlState<string>("q", "");
    const [show, setShow] = useUrlState<ApplicationShow>("show", "all", { allowed: SHOWN });
    const [stage, setStage] = useUrlState<string>("stage", "");
    const [program, setProgram] = useUrlState<string>("program", "");
    const [owner, setOwner] = useUrlState<string>("owner", "");
    const { paging, ready, firstPage, changePaging } = useUrlPaging();
    const page = paging.page + 1;
    const [rows, setRows] = useState<any[]>([]),
        [total, setTotal] = useState(0),
        [loading, setLoading] = useState(true),
        [error, setError] = useState(""),
        [attempt, setAttempt] = useState(0),
        [open, setOpen] = useState(false),
        [importing, setImporting] = useState(false);
    const [picked, setPicked] = useState<string[]>([]);
    const [allPicked, setAllPicked] = useState(false);
    const [bulk, setBulk] = useState<"owner" | "stage" | null>(null);
    const canManage = canUseApplications(user, "manage"), canUpdate = canUseApplications(user, "update");
    const clearPicked = () => { setPicked([]); setAllPicked(false); };
    const [stageRows, setStageRows] = useState<Array<{ name: string; requiredFieldIds?: string[] }>>([]);
    const stages = useMemo(() => [...new Set(stageRows.map((item) => item.name))].sort((a, b) => a.localeCompare(b)), [stageRows]);
    const [programs, setPrograms] = useState<Array<{ id: string; name: string }>>([]);
    const [people, setPeople] = useState<Array<{ id: string; name: string | null; email: string }>>([]);
    useEffect(() => {
        if (!allowed) return;
        // A list that can't be read only leaves its filter without choices.
        apiFetch<Array<{ name: string; requiredFieldIds?: string[] }>>("/catalog/application-stages").then((data) => setStageRows(Array.isArray(data) ? data : [])).catch(() => undefined);
        apiFetch<Array<{ id: string; name: string }>>("/catalog/programs").then((data) => setPrograms(Array.isArray(data) ? data : [])).catch(() => undefined);
        apiFetch<Array<{ id: string; name: string | null; email: string }>>("/users").then((data) => setPeople(Array.isArray(data) ? data : [])).catch(() => undefined);
    }, [allowed]);
    // The workspace's own fields: as columns, as filters, and in the bulk window where a stage asks for them. With one
    // program chosen, only the fields its applications have.
    const definitions = useCustomFieldDefinitions("APPLICATION");
    const ownFields = useMemo(() => {
        const access = user ? fieldPermissionMap(user as any, "applications") : {};
        return definitions.filter((field) => access[field.key] !== "hidden" && (!program || !field.entityTypeId || field.entityTypeId === program)).map((field) => ({ ...field, type: field.type ?? "TEXT", readOnly: access[field.key] === "readonly" }));
    }, [definitions, user, program]);
    const needs = useMemo(() => {
        const byStage: Record<string, ApplicationFormField[]> = {};
        for (const item of stageRows) for (const field of ownFields) if (item.requiredFieldIds?.includes(field.id) && !byStage[item.name]?.includes(field)) (byStage[item.name] ??= []).push(field);
        return byStage;
    }, [stageRows, ownFields]);
    const filterFields = useMemo<FilterField[]>(() => customFieldFilterFields(ownFields), [ownFields]);
    const [urlFields, setUrlFields] = useUrlState<string>("fields", "");
    const fieldGroups = useMemo<FilterGroup[]>(() => parseGroups(urlFields), [urlFields]);
    const [filterOpen, setFilterOpen] = useState(false);
    const applyFields = (groups: FilterGroup[]) => { setUrlFields(groupsToQuery(groups)); firstPage(); };
    const chips = chipsFromGroups(fieldGroups, applyFields, {
        field: (key) => filterFields.find((field) => field.key === key)?.label ?? "A field you can't see",
        value: (_key, value) => (value === true || value === "true" ? "Yes" : value === false || value === "false" ? "No" : String(value ?? "")),
    });
    const previewCount = async (groups: FilterGroup[]) => (await apiFetch<any>(`/applications?${new URLSearchParams(Object.entries({ ...filters, fields: groupsToQuery(groups) }).filter(([, value]) => value))}`)).total as number;
    const columnDefaults = useMemo(() => customFieldColumnsHidden(ownFields), [ownFields]);
    // The same filters for the list and the file.
    const filters = useMemo(() => ({ search: search.trim(), show: show === "all" ? "" : show, stage, program, owner, fields: urlFields }), [search, show, stage, program, owner, urlFields]);
    const query = useMemo(() => new URLSearchParams(Object.entries(filters).filter(([, value]) => value)).toString(), [filters]);
    const narrowed = query !== "";
    // What was ticked belongs to the list as it was filtered then.
    useEffect(() => { setPicked([]); setAllPicked(false); }, [query]);
    const change = (set: (value: string) => void) => (value: string) => { set(value === ALL ? "" : value); firstPage(); };
    const clearFilters = () => { setSearch(""); setShow("all"); setStage(""); setProgram(""); setOwner(""); setUrlFields(""); firstPage(); };
    useEffect(() => {
        if (!allowed || !ready) return;
        const controller = new AbortController();
        setLoading(true);
        setError("");
        const timer = setTimeout(
            () =>
                apiFetch<any>(`/applications?${query ? `${query}&` : ""}page=${page}`, { signal: controller.signal })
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
    }, [allowed, ready, query, page, attempt]);
    useListScrollRestore(!loading && rows.length > 0);
    const columns: ColumnDef<any, any>[] = [
        {
            accessorKey: "applicationNumber",
            header: "Application",
            size: 160,
            cell: ({ row }) => (
                <HoverLink className="font-medium hover:underline" href={"/dashboard/applications/" + row.original.id} onClick={(event) => event.stopPropagation()}>
                    {row.original.applicationNumber}
                </HoverLink>
            ),
        },
        { id: "applicant", header: "Applicant", size: 200, cell: ({ row }) => row.original.applicantName || <span className="text-muted-foreground">{noApplicant(row.original)}</span> },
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
        { id: "documents", header: "Documents", size: 120, cell: ({ row }) => (row.original.documentsLeft ? <Badge tone="warning">{row.original.documentsLeft} left</Badge> : <span className="text-muted-foreground">None left</span>) },
        { id: "owner", header: "Owner", size: 150, cell: ({ row }) => row.original.ownerName || <span className="text-muted-foreground">No owner</span> },
        { id: "created", header: "Created", size: 115, cell: ({ row }) => <span className="text-sm text-muted-foreground" title={formatWorkspaceDateTime(row.original.createdAt)}>{formatWorkspaceDate(row.original.createdAt)}</span> },
    ];
    columns.push(...buildCustomFieldColumns<any>(ownFields));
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
                            <HoverLink href="/dashboard/applications/numbering">Numbering rules</HoverLink>
                        </Button>
                    ) : null}
                    {user?.isTenantAdmin || user?.isPlatformAdmin ? <Button variant="outline" onClick={() => setImporting(true)}><FileUp className="size-4" />Import</Button> : null}
                    <QueueExportButton moduleName="REPORTS" filters={tableExportRequest("APPLICATIONS", filters)} />
                </>}
                primaryAction={canUseApplications(user, "create") ? <Button onClick={() => setOpen(true)}><Plus className="size-4" />Create application</Button> : undefined}
            />
            {/* A table with server paging instead of a card grid (UI/UX plan §5.16). */}
            <DataTable
                storageKey="applications-table"
                data={rows}
                columns={columns}
                defaultColumnVisibility={columnDefaults}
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
                enableRowSelection={canManage || canUpdate}
                rowSelectionIds={picked}
                onRowSelectionIdsChange={(ids) => { setPicked(ids); setAllPicked(false); }}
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
                        chips={chips}
                        onClearAll={() => applyFields([])}
                        quickFilters={APPLICATION_SHOW}
                        quickFilter={show}
                        onQuickFilterChange={(value) => { setShow(value); firstPage(); }}
                        actions={
                            <>
                                <Select value={stage || ALL} onValueChange={change(setStage)}>
                                    <SelectTrigger aria-label="Stage filter" className="h-8 w-40"><SelectValue /></SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value={ALL}>All stages</SelectItem>
                                        {[...new Set([...stages, ...(stage ? [stage] : [])])].map((name) => <SelectItem key={name} value={name}>{name}</SelectItem>)}
                                    </SelectContent>
                                </Select>
                                <Select value={program || ALL} onValueChange={change(setProgram)}>
                                    <SelectTrigger aria-label="Program filter" className="h-8 w-40"><SelectValue placeholder="One program" /></SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value={ALL}>All programs</SelectItem>
                                        {programs.map((item) => <SelectItem key={item.id} value={item.id}>{item.name}</SelectItem>)}
                                    </SelectContent>
                                </Select>
                                <Select value={owner || ALL} onValueChange={change(setOwner)}>
                                    <SelectTrigger aria-label="Owner filter" className="h-8 w-40"><SelectValue placeholder="One person" /></SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value={ALL}>All owners</SelectItem>
                                        <SelectItem value={MINE}>Mine</SelectItem>
                                        <SelectItem value={NO_OWNER}>No owner</SelectItem>
                                        {people.map((person) => <SelectItem key={person.id} value={person.id}>{person.name || person.email}</SelectItem>)}
                                    </SelectContent>
                                </Select>
                                {filterFields.length ? <Button variant="outline" size="sm" onClick={() => setFilterOpen(true)}><FilterIcon className="size-4" />Filters{chips.length ? ` (${chips.length})` : ""}</Button> : null}
                            </>
                        }
                    />
                }
                mobileCard={(row: any) => (
                    <div className="space-y-1">
                        <div className="flex items-start justify-between gap-2">
                            <span className="font-medium">{row.applicationNumber}</span>
                            {row.stageName ? <Badge tone="neutral">{row.stageName}</Badge> : null}
                        </div>
                        <p className="break-words text-sm">{row.applicantName || noApplicant(row)}</p>
                        <p className="break-words text-xs text-muted-foreground">
                            {row.universityName} · {row.programName}
                            {row.intakeName ? " · " + row.intakeName : ""}
                        </p>
                        <p className="text-xs text-muted-foreground">{row.ownerName || "No owner"}{row.documentsLeft ? ` · ${row.documentsLeft} ${row.documentsLeft === 1 ? "document" : "documents"} left` : ""}</p>
                    </div>
                )}
                emptyState={
                    narrowed
                        ? {
                              kind: "no-match",
                              title: "No applications match",
                              description: "Try another search, or change the filters.",
                              action: (
                                  <Button variant="outline" onClick={clearFilters}>
                                      Clear search and filters
                                  </Button>
                              ),
                          }
                        : {
                              title: "No applications yet",
                              description: "Applications need a program with an open application stage in the product catalog.",
                          }
                }
            />
            <SelectionBar
                className="max-md:in-data-[chat-button=on]:bottom-36 md:in-data-[chat-button=on]:max-w-[calc(100vw-176px)]"
                count={allPicked ? total : picked.length}
                totalMatching={total}
                allMatchingSelected={allPicked}
                onSelectAllMatching={() => { setPicked(rows.map((row) => row.id)); setAllPicked(true); }}
                onClear={clearPicked}
                actions={[
                    ...(canUpdate ? [{ label: "Change stage", icon: <Tag className="size-4" />, onClick: () => setBulk("stage") }] : []),
                    ...(canManage ? [{ label: "Change owner", icon: <UserCog className="size-4" />, onClick: () => setBulk("owner") }] : []),
                ]}
            />
            {bulk ? (
                <BulkApplicationsDialog
                    kind={bulk}
                    selected={allPicked ? total : picked.length}
                    resolveIds={async () => (allPicked ? fetchMatchingIds("/applications", query) : picked)}
                    stages={stages}
                    needs={needs}
                    onClose={() => setBulk(null)}
                    onDone={() => { clearPicked(); setAttempt((n) => n + 1); }}
                />
            ) : null}
            <AdvancedFilterDrawer open={filterOpen} onClose={() => setFilterOpen(false)} initialGroups={fieldGroups} storageKey="applications" fields={filterFields} previewCount={previewCount} onApply={applyFields} />
            <CreateApplicationDialog open={open} onClose={() => setOpen(false)} />
            {importing ? <ImportApplicationsDialog onClose={() => setImporting(false)} onChanged={() => setAttempt((n) => n + 1)} /> : null}
        </div>
    );
}
