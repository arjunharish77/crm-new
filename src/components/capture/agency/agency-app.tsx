"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LogOut, Upload } from "lucide-react";
import { toast } from "sonner";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { FormField } from "@/components/common/form-field";
import { ListToolbar } from "@/components/common/list-toolbar";
import { TableSkeleton } from "@/components/common/skeletons";
import { StatusBadge } from "@/components/common/status-badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { AgencyShow } from "@/lib/capture/sources";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import type { AgencyFilter, AgencyLead } from "@/lib/server/capture/agency-page";
import type { UploadShown } from "@/lib/server/capture/uploads";
import { LeadFileWindow, type Ask } from "../lead-file-window";
import { UploadsTable } from "../uploads-table";

type Leads = { rows: AgencyLead[]; next: string | null };
type Page = { workspace: string; name: string; isActive: boolean; person: { name: string | null; email: string }; shows: Array<{ key: AgencyShow; label: string }>; template: string[]; uploads: UploadShown[]; leads: Leads };
class Refusal extends Error { constructor(message: string, readonly status: number) { super(message); } }
/** Talks to this page's own addresses only; nothing of the CRM's sign-in is used. */
async function call<T>(path: string, init?: RequestInit): Promise<T> {
    let response: Response;
    try { response = await fetch(path, { ...init, credentials: "same-origin", headers: init?.body ? { "Content-Type": "application/json" } : undefined }); } catch { throw new Refusal("There is no connection. Check your internet and try again.", 0); }
    const answer = await response.json().catch(() => null);
    if (!response.ok) throw new Refusal(answer?.message || "Something went wrong. Try again in a few minutes.", response.status);
    return answer as T;
}
const post = (body: unknown): RequestInit => ({ method: "POST", body: JSON.stringify(body) });

const Frame = ({ children }: { children: React.ReactNode }) => <main className="mx-auto flex min-h-dvh w-full max-w-md flex-col justify-center gap-4 px-4 py-10">{children}</main>;

/** Signing in: with the link's key, which is used only when the person presses the button, or by asking for a new link. */
function SignIn({ base, token, onIn }: { base: string; token: string | null; onIn: () => void }) {
    const [link, setLink] = useState(token), [email, setEmail] = useState(""), [sent, setSent] = useState(false), [busy, setBusy] = useState(false), [failure, setFailure] = useState<string | null>(null);
    const run = async (work: () => Promise<void>) => { if (busy) return; setBusy(true); setFailure(null); try { await work(); } catch (error) { setFailure((error as Error).message); } finally { setBusy(false); } };
    if (link) return (
        <Frame>
            <h1 className="text-xl font-semibold">Your leads</h1>
            <p className="text-sm text-muted-foreground">Press the button to open your page.</p>
            <Button isLoading={busy} onClick={() => void run(async () => { try { await call(`${base}/session`, post({ token: link })); onIn(); } catch (error) { if ((error as Refusal).status === 400) setLink(null); throw error; } })}>Continue</Button>
            {failure ? <p role="alert" className="text-sm text-destructive">{failure}</p> : null}
        </Frame>
    );
    return (
        <Frame>
            <h1 className="text-xl font-semibold">Your leads</h1>
            {failure ? <p role="alert" className="text-sm text-destructive">{failure}</p> : null}
            {sent ? <p role="status" className="text-sm">If this address may open the page, a link is on its way to it. It works for 30 minutes. Look in the spam folder too.</p> : (
                <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); void run(async () => { await call(`${base}/link`, post({ email })); setSent(true); }); }}>
                    <FormField id="agency-email" label="Your email address" required><Input type="email" autoComplete="email" maxLength={254} value={email} onChange={(event) => setEmail(event.target.value)} /></FormField>
                    <Button type="submit" className="w-full" isLoading={busy} disabled={!email.trim()}>Email me a link</Button>
                </form>
            )}
        </Frame>
    );
}

const STATE: Record<AgencyLead["state"], { tone: "success" | "info" | "neutral" | "danger"; label: string }> = { WAITING: { tone: "neutral", label: "Being taken in" }, NEW: { tone: "success", label: "New" }, KNOWN: { tone: "info", label: "Already with us" }, AGAIN: { tone: "neutral", label: "Sent before by you" }, REFUSED: { tone: "danger", label: "Refused" } };
const FILTERS: Array<{ value: AgencyFilter; label: string }> = [{ value: "ALL", label: "All" }, { value: "NEW", label: "New" }, { value: "KNOWN", label: "Already with us" }, { value: "REFUSED", label: "Refused" }];
const shownValue = (lead: AgencyLead, key: AgencyShow) => (lead.state !== "NEW" ? "—" : key === "STATUS" ? lead.status ?? "—" : key === "CONTACTED" ? (lead.contacted ? "Yes" : "Not yet") : key === "STAGE" ? lead.stage ?? "—" : lead.enrolled ? "Yes" : "Not yet");
const HEADING: Record<AgencyShow, string> = { STATUS: "Status", CONTACTED: "Contacted", STAGE: "Stage", ENROLLED: "Won" };

export function AgencyApp({ sourceId }: { sourceId: string }) {
    const base = `/api/agency/${encodeURIComponent(sourceId)}`;
    // Taken out of the address at once, so that it isn't in the history or on a screenshot.
    const [token, setToken] = useState<string | null>(null), [state, setState] = useState<"loading" | "out" | "in" | "failed">("loading"), [page, setPage] = useState<Page | null>(null), [leads, setLeads] = useState<Leads | null>(null);
    const [filter, setFilter] = useState<AgencyFilter>("ALL"), [upload, setUpload] = useState<UploadShown | null>(null), [sending, setSending] = useState(false), [more, setMore] = useState(false);
    const uploadId = upload?.id, query = useCallback((before?: string) => `${base}?${new URLSearchParams({ filter, ...(uploadId ? { uploadId } : {}), ...(before ? { before } : {}) })}`, [base, filter, uploadId]);
    // The answer to an earlier filter can come after the one that is wanted now.
    const wanted = useRef("");
    const longer = useRef(false);
    /** `quiet`: only the numbers again. A look that fails closes nothing, and a list that was made longer stays. */
    const load = useCallback(async (quiet = false) => {
        const mine = wanted.current = query();
        if (!quiet) longer.current = false;
        try { const next = await call<Page>(mine); if (wanted.current !== mine) return; setPage(next); if (!longer.current) setLeads(next.leads); setState("in"); }
        catch (error) { if (wanted.current !== mine) return; if ((error as Refusal).status === 401) setState("out"); else if (!quiet) setState("failed"); }
    }, [query]);
    useEffect(() => {
        const found = /^#in=([A-Za-z0-9_-]{43})$/.exec(window.location.hash)?.[1];
        if (found) { setToken(found); window.history.replaceState(null, "", window.location.pathname); setState("out"); }
    }, []);
    useEffect(() => { if (!token) void load(); }, [load, token]);
    const working = page?.uploads.some((item) => item.status === "WORKING");
    useEffect(() => { if (!working || state !== "in") return; const timer = setInterval(() => { if (document.visibilityState === "visible") void load(true); }, 10_000); return () => clearInterval(timer); }, [working, state, load]);
    const ask = useMemo<Ask>(() => (path, body) => call(`${base}/${path}`, post(body)), [base]);
    const loadMore = async () => { if (!leads?.next) return; const mine = wanted.current; setMore(true); try { const { leads: next } = await call<{ leads: Leads }>(query(leads.next)); if (wanted.current === mine) { longer.current = true; setLeads({ rows: [...leads.rows, ...next.rows], next: next.next }); } } catch (error) { toast.error((error as Error).message); } finally { setMore(false); } };
    const signOut = async () => { await call(`${base}/session`, { method: "DELETE" }).catch(() => undefined); setPage(null); setLeads(null); setToken(null); setState("out"); };

    if (state === "out") return <SignIn key={token ?? "ask"} base={base} token={token} onIn={() => setToken(null)} />;
    if (state === "failed") return <Frame><ErrorState description="The page couldn't be loaded." onRetry={() => { setState("loading"); void load(); }} /></Frame>;
    return (
        <main className="mx-auto w-full max-w-[1080px] space-y-5 px-4 py-6">
            <header className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0"><h1 className="truncate text-xl font-semibold">{page ? `Your leads for ${page.workspace}` : "Your leads"}</h1><p className="truncate text-sm text-muted-foreground">{page ? `${page.name}, signed in as ${page.person.email}` : " "}</p></div>
                <div className="flex gap-2"><Button variant="outline" onClick={() => void signOut()}><LogOut className="size-4" aria-hidden />Sign out</Button><Button disabled={!page?.isActive} onClick={() => setSending(true)}><Upload className="size-4" aria-hidden />Upload leads</Button></div>
            </header>
            {!page || !leads ? <TableSkeleton rows={8} columns={5} hasToolbar={false} /> : (
                <>
                    {page.isActive ? null : <p role="status" className="rounded-lg border px-3 py-2 text-sm">No new leads are taken in at the moment. Ask {page.workspace} about it.</p>}
                    {page.uploads.length ? <section className="space-y-2"><h2 className="text-sm font-semibold">Files</h2><UploadsTable uploads={page.uploads} onOpen={setUpload} /></section> : null}
                    <section className="space-y-2">
                        <h2 className="text-sm font-semibold">Leads</h2>
                        <ListToolbar<AgencyFilter> quickFilters={FILTERS} quickFilter={filter} onQuickFilterChange={setFilter} chips={upload ? [{ id: "file", label: `File: ${upload.fileName}`, onRemove: () => setUpload(null) }] : undefined} />
                        {!leads.rows.length ? <EmptyState kind={filter === "ALL" && !upload ? "empty" : "no-match"} title={filter === "ALL" && !upload ? "No leads yet" : "Nothing here"} description={filter === "ALL" && !upload ? "Upload an Excel or CSV file. Each lead is then listed here with what became of it." : undefined} /> : (
                            <Card className="gap-0 overflow-hidden py-0">
                                <Table data-phone-cards>
                                    <TableHeader><TableRow><TableHead>Name</TableHead><TableHead>Phone or email</TableHead><TableHead>Sent</TableHead><TableHead>Result</TableHead>{page.shows.map((show) => <TableHead key={show.key}>{HEADING[show.key]}</TableHead>)}</TableRow></TableHeader>
                                    <TableBody autoPage={false}>{leads.rows.map((lead) => (
                                        <TableRow key={lead.id}>
                                            <TableCell data-label="Name" className="max-w-48 max-md:max-w-none truncate font-medium" title={lead.fileName ? `${lead.fileName}, row ${lead.row}` : undefined}>{lead.name}</TableCell>
                                            <TableCell data-label="Phone or email" className="max-w-52 max-md:max-w-none truncate">{lead.phone ?? lead.email ?? "—"}</TableCell>
                                            <TableCell data-label="Sent" className="whitespace-nowrap">{formatWorkspaceDateTime(lead.sentAt)}</TableCell>
                                            <TableCell data-label="Result" className="whitespace-normal"><div className="min-w-0 max-w-64 max-md:text-right"><StatusBadge tone={STATE[lead.state].tone}>{STATE[lead.state].label}</StatusBadge>{lead.reason ? <span className="mt-0.5 block text-xs text-muted-foreground">{lead.reason}</span> : null}</div></TableCell>
                                            {page.shows.map((show) => <TableCell key={show.key} data-label={HEADING[show.key]}>{shownValue(lead, show.key)}</TableCell>)}
                                        </TableRow>
                                    ))}</TableBody>
                                </Table>
                                {leads.next ? <div className="border-t p-2 text-center"><Button variant="ghost" isLoading={more} onClick={() => void loadMore()}>Load more</Button></div> : null}
                            </Card>
                        )}
                    </section>
                </>
            )}
            {sending && page ? <LeadFileWindow ask={ask} sent={page.uploads} template={page.template} onClose={() => setSending(false)} onSent={() => { setSending(false); toast.success("Leads sent. They are taken in within a few minutes."); void load(); }} /> : null}
        </main>
    );
}
