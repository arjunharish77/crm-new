"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { UserSearch } from "lucide-react";
import { PageHeader } from "@/components/layout/page-header";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { PageTabs, usePageTab } from "@/components/common/page-tabs";
import { RecordPicker } from "@/components/common/record-picker";
import { TableSkeleton } from "@/components/common/skeletons";
import { StatusBadge } from "@/components/common/status-badge";
import { Label } from "@/components/ui/label";
import { useUrlState } from "@/hooks/use-url-state";
import { partlyOffNotes, type AccessReview } from "@/lib/access-review";
import { AccountPanel, FieldsPanel, LinesPanel, RecordsPanel, TypesPanel, WhyPanel, useReviewFetch } from "./review-panels";

const TABS = [
    { value: "modules", label: "Modules" },
    { value: "records", label: "Records they see" },
    { value: "types", label: "Record types" },
    { value: "fields", label: "Fields" },
    { value: "rights", label: "Special rights" },
    { value: "account", label: "Account" },
    { value: "why", label: "Ask why" },
] as const;

const LINK = "rounded-sm text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

// Settings › Users & access › Access check (old checklist item #120). Read-only: pick a person and
// see what they can see and do as the server decides it now, with the setting each answer comes
// from. Every answer is worked out on the server by the functions that enforce it; this page only
// shows it. Workspace admins only (the API refuses anyone else).
export default function AccessCheckPage() {
    const [personId, setPersonId] = useUrlState<string>("user", "");
    const [tab, setTab] = usePageTab(TABS, "modules");
    // False until the address has been read, so a link to one person never shows "Choose a person" first.
    const [ready, setReady] = useState(false);
    useEffect(() => { setReady(true); }, []);
    const review = useReviewFetch<AccessReview>(personId ? `/admin/users/${encodeURIComponent(personId)}/access-review` : null);
    // The answer on screen belongs to the person in the address: never the one picked before.
    const data = review.data && review.data.person.id === personId ? review.data : null;

    return (
        <div className="min-w-0">
            <PageHeader title="Access check" description="What one person can see and do right now, and which setting decides it." />

            <div className="mb-3 flex min-w-0 flex-wrap items-end gap-x-4 gap-y-2">
                <div className="w-72 max-w-full space-y-1">
                    <Label htmlFor="access-check-person">Person</Label>
                    <RecordPicker id="access-check-person" entity="user" allowClear={false} value={personId || null} onChange={(id) => setPersonId(id ?? "")} placeholder="Choose a person" />
                </div>
                {data ? (
                    <div className="flex min-w-0 flex-wrap items-center gap-2 pb-1 text-sm text-muted-foreground">
                        <span className="min-w-0 truncate" title={data.person.email}>{data.person.email}</span>
                        <StatusBadge tone="info" label={data.person.roleName ?? "No role"} />
                        {data.person.teamName ? <StatusBadge tone="neutral" label={data.person.teamName} /> : null}
                        {data.person.canSignIn ? null : <StatusBadge tone="warning" label="Can't sign in" />}
                    </div>
                ) : null}
            </div>

            {!ready ? (
                <TableSkeleton rows={8} columns={3} hasToolbar={false} />
            ) : !personId ? (
                <EmptyState icon={<UserSearch />} title="Choose a person" description="You'll see each part of the CRM they can use, whose records they see, hidden fields and special rights, each with the role, template or setting it comes from." />
            ) : review.failed ? (
                review.missing
                    ? <EmptyState title="This person isn't in this workspace" description="Choose someone from the list." />
                    : <ErrorState variant="inline" description="This person's access couldn't be worked out." onRetry={review.retry} />
            ) : !data ? (
                <TableSkeleton rows={8} columns={3} hasToolbar={false} />
            ) : (
                <>
                    {data.person.canSignIn ? null : (
                        <p role="status" className="mb-3 rounded-lg border bg-muted px-3 py-2 text-sm">
                            {data.account.find((line) => line.key === "account")?.detail}
                        </p>
                    )}
                    <PageTabs tabs={TABS} value={tab} onChange={setTab} label="Access check" className="mb-3" />
                    <div role="tabpanel" aria-labelledby={`tab-${tab}`} className="min-w-0 space-y-3">
                        {tab === "modules" ? (
                            <>
                                <LinesPanel lines={data.parts} what="Part of the CRM" exportName="Access check modules" />
                                {partlyOffNotes(data.parts).map((note) => <p key={note} className="text-xs text-muted-foreground">{note}</p>)}
                                {data.workspaceOff.length ? (
                                    <p className="text-xs text-muted-foreground">
                                        Also switched off for the whole workspace: {data.workspaceOff.join(", ")}. See <Link className={LINK} href="/dashboard/settings/workspace/modules">Modules</Link>.
                                    </p>
                                ) : null}
                                <p className="text-xs text-muted-foreground">
                                    Change these in <Link className={LINK} href="/dashboard/settings/access/roles">Roles &amp; permissions</Link>, or give the person another role in <Link className={LINK} href="/dashboard/settings/access/users">Users</Link>.
                                </p>
                            </>
                        ) : null}
                        {tab === "records" ? <RecordsPanel personId={personId} records={data.records} /> : null}
                        {tab === "types" ? <TypesPanel rows={data.types} /> : null}
                        {tab === "fields" ? <FieldsPanel groups={data.fields} notes={data.fieldNotes} /> : null}
                        {tab === "rights" ? <LinesPanel lines={data.rights} what="Right" exportName="Access check special rights" /> : null}
                        {tab === "account" ? <AccountPanel lines={data.account} layers={data.layers} /> : null}
                        {tab === "why" ? <WhyPanel personId={personId} personName={data.person.name} /> : null}
                    </div>
                </>
            )}
        </div>
    );
}
