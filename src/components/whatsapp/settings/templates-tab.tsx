"use client";

import { useCallback, useEffect, useState } from "react";
import { Pencil, Plus, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { ListPager, pageRange } from "@/components/common/list-pager";
import { ListToolbar } from "@/components/common/list-toolbar";
import { StatusBadge } from "@/components/common/status-badge";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { templateTitle } from "@/components/whatsapp/chat-composer";
import { apiFetch } from "@/lib/api";
import { isAbortError, useAbortableRequest } from "@/hooks/use-abortable-request";
import { blankRules, SETUP_NAMES, TEMPLATE_TYPES, type SetupState } from "@/lib/whatsapp/blanks";
import { renderTemplate } from "@/lib/whatsapp/templates";
import { TemplateBuilderDialog } from "./template-builder-dialog";
import { TemplateDialog } from "./template-dialog";
import type { AdminTemplate, Connection, TemplatePage } from "./types";

// Settings › WhatsApp › Templates (W12, W14): the workspace's templates a page at a time, with filters by
// account, number, connector, category, status, type and set-up; each one's blanks, and the numbers it
// may be sent from. A filter is shown only when there is more than one choice, as the inbox does.

const STATUS_NAMES: Record<string, string> = { APPROVED: "Approved", PENDING: "Waiting for Meta", REJECTED: "Rejected by Meta", PAUSED: "Paused by Meta", DISABLED: "Turned off by Meta", REMOVED: "Deleted in Meta" };
const CATEGORY_NAMES: Record<string, string> = { MARKETING: "Marketing", UTILITY: "Update or reminder", AUTHENTICATION: "Login code" };
const PROVIDER_NAMES: Record<string, string> = { META: "Meta", ENGATI: "Engati" };
const PAGE_SIZE = 25;
const EVERY = "every";
type Setup = "ALL" | Exclude<SetupState, "READY">;

function FilterSelect({ label, every, value, onChange, choices }: { label: string; every: string; value: string; onChange: (value: string) => void; choices: Array<{ id: string; name: string }> }) {
    const known = choices.some((choice) => choice.id === value);
    return (
        <Select value={known ? value : EVERY} onValueChange={(next) => onChange(next === EVERY ? "" : next)}>
            <SelectTrigger size="sm" aria-label={label} className="max-w-48"><SelectValue /></SelectTrigger>
            <SelectContent>
                <SelectItem value={EVERY}>{every}</SelectItem>
                {choices.map((choice) => <SelectItem key={choice.id} value={choice.id}>{choice.name}</SelectItem>)}
            </SelectContent>
        </Select>
    );
}

/** "3 blanks: 2 fixed, 1 users can change", for the template's line. */
function blanksSummary(template: AdminTemplate): string {
    const rules = blankRules({ components: template.components, category: template.category, variables: template.variables, legacyBlanks: template.setup === "OLD_RULE" });
    const open = rules.filter((rule) => rule.editable).length, unset = rules.filter((rule) => !rule.ready).length;
    const parts = [rules.length - open - unset ? `${rules.length - open - unset} fixed` : null, open ? `${open} users can change` : null, unset ? `${unset} not set` : null].filter(Boolean);
    return `${rules.length} blank${rules.length === 1 ? "" : "s"}: ${parts.join(", ")}`;
}

export function TemplatesTab({ connections, onSynced, refreshKey = 0 }: {
    connections: Connection[];
    /** The page reads its settings again (an account's "last read from Meta", its App ID). */
    onSynced: () => void;
    /** Changes when another tab changed what this one shows (a number's templates): the list is read again. */
    refreshKey?: number;
}) {
    const nextSignal = useAbortableRequest();
    const [data, setData] = useState<TemplatePage | null>(null);
    const [failure, setFailure] = useState<string | null>(null);
    const [busy, setBusy] = useState<string | null>(null);
    const [search, setSearch] = useState("");
    const [setup, setSetup] = useState<Setup>("ALL");
    const [account, setAccount] = useState("");
    const [number, setNumber] = useState("");
    const [provider, setProvider] = useState("");
    const [category, setCategory] = useState("");
    const [status, setStatus] = useState("");
    const [type, setType] = useState("");
    const [page, setPage] = useState(1);
    const [editing, setEditing] = useState<AdminTemplate | null>(null);
    const [building, setBuilding] = useState(false);

    const load = useCallback(async () => {
        const query = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE) });
        for (const [key, value] of Object.entries({ search: search.trim(), connectionId: account, numberId: number, provider, category, status, type, setup: setup === "ALL" ? "" : setup })) if (value) query.set(key, value);
        try {
            // A late answer never replaces a newer one: the earlier request is cancelled.
            const next = await apiFetch<TemplatePage>(`/communications/whatsapp/templates?${query}`, { signal: nextSignal() });
            setData(next);
            setFailure(null);
            // The list got shorter than the page that was open (a filter, a deleted template).
            if (next.total && !next.templates.length && page > 1) setPage(1);
        } catch (error) {
            if (!isAbortError(error)) setFailure((error as Error)?.message || "The templates couldn't be loaded");
        }
    }, [page, search, account, number, provider, category, status, type, setup, nextSignal]);
    useEffect(() => { void load(); }, [load, refreshKey]);
    /** A filter change starts again at the first page. */
    const filtered = <T,>(set: (value: T) => void) => (value: T) => { set(value); setPage(1); };

    const metaAccounts = connections.filter((connection) => connection.status === "ACTIVE" && connection.provider === "META");
    const numbers = connections.flatMap((connection) => connection.numbers.filter((item) => item.isActive).map((item) => ({ ...item, connectionId: connection.id })));
    const numbersOf = (connectionId: string) => numbers.filter((item) => item.connectionId === connectionId);
    const sync = async (connection: Connection) => {
        setBusy(`sync-${connection.id}`);
        try {
            const { synced, skipped } = await apiFetch<{ synced: number; skipped: number }>(`/communications/whatsapp/connections/${connection.id}/sync-templates`, { method: "POST" });
            toast.success(`${synced} template${synced === 1 ? "" : "s"} read from Meta${skipped ? `, ${skipped} not supported` : ""}`);
        } catch (error) {
            toast.error((error as Error)?.message || "Templates couldn't be read");
        } finally {
            await load();
            onSynced();
            setBusy(null);
        }
    };
    const setHidden = async (template: AdminTemplate, shown: boolean) => {
        setBusy(template.id);
        try {
            await apiFetch(`/communications/whatsapp/templates/${template.id}`, { method: "PATCH", body: JSON.stringify({ isHidden: !shown }) });
            toast.success(shown ? "Shown in the chat" : "Hidden from the chat");
        } catch (error) {
            toast.error((error as Error)?.message || "The change couldn't be saved");
        } finally {
            await load();
            setBusy(null);
        }
    };

    const facets = data?.facets;
    const range = pageRange(data?.total ?? 0, PAGE_SIZE, page - 1);
    const anyFilter = !!(search.trim() || account || number || provider || category || status || type || setup !== "ALL");
    const clear = () => { setSearch(""); setAccount(""); setNumber(""); setProvider(""); setCategory(""); setStatus(""); setType(""); setSetup("ALL"); setPage(1); };
    const quickFilters = [
        { value: "ALL" as Setup, label: "All", count: facets?.all },
        ...(facets?.needsSetup || setup === "NEEDS_SETUP" ? [{ value: "NEEDS_SETUP" as Setup, label: SETUP_NAMES.NEEDS_SETUP, count: facets?.needsSetup }] : []),
        ...(facets?.oldRule || setup === "OLD_RULE" ? [{ value: "OLD_RULE" as Setup, label: SETUP_NAMES.OLD_RULE, count: facets?.oldRule }] : []),
    ];
    const numberWords = (template: AdminTemplate) => {
        const own = numbersOf(template.connectionId);
        if (template.numberIds === null) return null;
        const on = own.filter((item) => template.numberIds!.includes(item.id));
        return on.length === 1 ? `Only on ${on[0].displayPhone}` : `On ${on.length} of ${own.length} numbers`;
    };

    return (
        <div className="min-w-0 space-y-2">
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                <p className="min-w-0 flex-1 basis-72 text-sm text-muted-foreground">Write one here or in Meta; Meta approves each one. Only a template can start a chat, or continue one after 24 hours.</p>
                <div className="flex flex-wrap gap-2">
                    {metaAccounts.map((connection) => <Button key={connection.id} size="sm" variant="outline" disabled={busy !== null} onClick={() => void sync(connection)}><RefreshCw className="size-4" aria-hidden />{busy === `sync-${connection.id}` ? "Reading…" : metaAccounts.length > 1 ? `Update from ${connection.name}` : "Update from Meta"}</Button>)}
                    {metaAccounts.length ? <Button size="sm" disabled={busy !== null} onClick={() => setBuilding(true)}><Plus className="size-4" aria-hidden />New template</Button> : null}
                </div>
            </div>
            {facets?.all ? (
                <ListToolbar
                    search={{ value: search, onChange: filtered(setSearch), placeholder: "Find a template", label: "Find a template" }}
                    quickFilters={quickFilters.length > 1 ? quickFilters : undefined} quickFilter={setup} onQuickFilterChange={filtered(setSetup)}
                    besideQuickFilters={<>
                        {connections.length > 1 ? <FilterSelect label="Account" every="Every account" value={account} onChange={filtered((next: string) => { setAccount(next); if (next && number && !numbersOf(next).some((item) => item.id === number)) setNumber(""); })} choices={connections.map((connection) => ({ id: connection.id, name: connection.name }))} /> : null}
                        {numbers.length > 1 ? <FilterSelect label="Number" every="Every number" value={number} onChange={filtered(setNumber)} choices={(account ? numbersOf(account) : numbers).map((item) => ({ id: item.id, name: [item.displayPhone, item.verifiedName].filter(Boolean).join(" · ") }))} /> : null}
                        {(facets.providers.length ?? 0) > 1 ? <FilterSelect label="Connector" every="Every connector" value={provider} onChange={filtered(setProvider)} choices={facets.providers.map((id) => ({ id, name: PROVIDER_NAMES[id] ?? id }))} /> : null}
                        {facets.categories.length > 1 ? <FilterSelect label="Category" every="Every category" value={category} onChange={filtered(setCategory)} choices={facets.categories.map((id) => ({ id, name: CATEGORY_NAMES[id] ?? id }))} /> : null}
                        {facets.statuses.length > 1 ? <FilterSelect label="Status" every="Every status" value={status} onChange={filtered(setStatus)} choices={facets.statuses.map((id) => ({ id, name: STATUS_NAMES[id] ?? "Not usable" }))} /> : null}
                        {facets.types.length > 1 ? <FilterSelect label="Type" every="Every type" value={type} onChange={filtered(setType)} choices={facets.types.map((id) => ({ id, name: TEMPLATE_TYPES[id] }))} /> : null}
                    </>}
                    onClearAll={anyFilter ? clear : undefined}
                />
            ) : null}
            {failure && !data ? <ErrorState variant="inline" title="The templates couldn't be loaded" description={failure} onRetry={() => void load()} />
                : !data ? <div aria-hidden className="divide-y border-y">{[0, 1, 2, 3, 4].map((row) => <div key={row} className="space-y-1.5 py-2"><Skeleton className="h-4 w-48" /><Skeleton className="h-4 w-full max-w-md" /></div>)}</div>
                : !facets?.all ? <p className="text-sm text-muted-foreground">No templates yet. Write one with New template, or make it in WhatsApp Manager and update from Meta.</p>
                : !data.templates.length ? <EmptyState variant="inline" kind="no-match" title="No template matches" description="Try other filters." />
                : (
                    <ul className="divide-y border-y">
                        {data.templates.map((template) => {
                            // A login-code template is never the chat's, but automations are offered it unless it is hidden (W15).
                            const usable = template.status === "APPROVED" && (!template.blockedReason || template.automationOnly === true);
                            const limited = numberWords(template);
                            const canSetUp = !template.blockedReason && (template.fields.length > 0 || numbersOf(template.connectionId).length > 1 || template.numberIds !== null);
                            return (
                                <li key={template.id} className="flex items-start justify-between gap-4 py-2">
                                    <div className="min-w-0 space-y-0.5">
                                        <div className="flex flex-wrap items-center gap-2">
                                            <p className="break-words text-sm font-medium">{templateTitle(template.name)}</p><span className="text-xs text-muted-foreground">{template.language}</span>
                                            <StatusBadge tone={template.status === "APPROVED" ? "success" : template.status === "PENDING" ? "warning" : "danger"}>{STATUS_NAMES[template.status] ?? "Not usable"}</StatusBadge>
                                            {!template.blockedReason && template.setup === "NEEDS_SETUP" ? <StatusBadge tone="warning">{SETUP_NAMES.NEEDS_SETUP}</StatusBadge> : null}
                                            {!template.blockedReason && template.setup === "OLD_RULE" ? <span title="Set up before values could be fixed: people can change every value"><StatusBadge tone="info">{SETUP_NAMES.OLD_RULE}</StatusBadge></span> : null}
                                            <span className="text-xs text-muted-foreground">{TEMPLATE_TYPES[template.type]}{limited ? ` · ${limited}` : ""}</span>
                                        </div>
                                        <p className="line-clamp-1 text-sm text-muted-foreground">{renderTemplate(template.components, {}, template.category).body}</p>
                                        {template.status === "APPROVED" && template.blockedReason ? <p className={template.automationOnly ? "text-sm text-muted-foreground" : "text-sm text-status-warning-foreground"}>{template.blockedReason}{template.automationOnly ? " Add it to an automation with the step \"Send WhatsApp Template\"." : ""}</p> : null}
                                        {template.note ? <p className="text-xs text-muted-foreground">{template.note}</p> : null}
                                        {template.fields.length && !template.blockedReason ? <Button size="sm" variant="link" className="h-auto p-0" onClick={() => setEditing(template)}>{blanksSummary(template)}</Button> : null}
                                    </div>
                                    <div className="flex shrink-0 items-center gap-2">
                                        {canSetUp ? <IconButton label={`Set up ${templateTitle(template.name)}`} onClick={() => setEditing(template)}><Pencil className="size-4" /></IconButton> : null}
                                        {usable ? <Switch aria-label={template.automationOnly ? `Offer ${templateTitle(template.name)} to automations` : `Show ${templateTitle(template.name)} in the chat`} checked={!template.isHidden} disabled={busy !== null} onCheckedChange={(shown) => void setHidden(template, shown)} /> : null}
                                    </div>
                                </li>
                            );
                        })}
                    </ul>
                )}
            {data ? <ListPager label="Templates" paging={{ ...range, previous: () => setPage((current) => Math.max(1, current - 1)), next: () => setPage((current) => current + 1) }} /> : null}
            {building ? <TemplateBuilderDialog connections={metaAccounts} onConnectionSaved={onSynced} onClose={() => setBuilding(false)} onCreated={() => { setBuilding(false); void load(); }} /> : null}
            {editing ? <TemplateDialog template={editing} numbers={numbersOf(editing.connectionId)} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); void load(); }} onChanged={() => void load()} /> : null}
        </div>
    );
}
