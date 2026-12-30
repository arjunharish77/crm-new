"use client";

import { useEffect, useState } from "react";
import { Copy, Globe, Plus, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { useConfirm } from "@/components/common/dialogs-provider";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { FormField } from "@/components/common/form-field";
import { Section } from "@/components/common/section";
import { TableSkeleton } from "@/components/common/skeletons";
import { StandardDialog } from "@/components/common/standard-dialog";
import { StatusBadge } from "@/components/common/status-badge";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { Input } from "@/components/ui/input";
import { useEditorDismissGuard } from "@/hooks/use-editor-dismiss-guard";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { copyWords } from "../copy-words";
import { cn } from "@/lib/utils";
import { fieldErrors, portalApi, saidBy, type DomainsAnswer, type PortalCan, type PortalDomain, type PortalEnvironment } from "../portal-api";

const STATUS = { WAITING: { tone: "warning", words: "Waiting for the two DNS records" }, CONNECTED: { tone: "success", words: "Connected" }, PROBLEM: { tone: "danger", words: "Not working: the DNS records are gone" } } as const;
const PLACES: Array<{ key: PortalEnvironment; title: string; description: string; most: number }> = [
    { key: "LIVE", title: "Live", description: "Where visitors go. With several, the others send people on to the main one.", most: 5 },
    { key: "STAGING", title: "Staging", description: "Where you and your testers try things before they go live. Search engines are kept out.", most: 1 },
];
export function AddressesTab({ portalId, can }: { portalId: string; can: PortalCan }) {
    const confirm = useConfirm(), [answer, setAnswer] = useState<DomainsAnswer | null>(null), [error, setError] = useState<string | null>(null), [round, setRound] = useState(0), [adding, setAdding] = useState<PortalEnvironment | null>(null), [busy, setBusy] = useState<string | null>(null);
    useEffect(() => {
        let left = false;
        portalApi.domains(portalId).then((loaded) => { if (!left) { setAnswer(loaded); setError(null); } }).catch((problem) => { if (!left) setError(saidBy(problem)); });
        return () => { left = true; };
    }, [portalId, round]);
    const run = async (key: string, work: () => Promise<DomainsAnswer>, said?: (now: DomainsAnswer) => string) => { setBusy(key); try { const now = await work(); setAnswer(now); if (said) toast.success(said(now)); } catch (problem) { toast.error(saidBy(problem)); } finally { setBusy(null); } };
    const remove = async (domain: PortalDomain) => { if (await confirm({ title: `Remove ${domain.hostname}?`, description: "The portal stops answering on this address at once.", confirmLabel: "Remove", destructive: true })) await run(domain.id, () => portalApi.removeDomain(portalId, domain.id)); };
    if (error && !answer) return <ErrorState description={error} onRetry={() => setRound((now) => now + 1)} />;
    if (!answer) return <TableSkeleton rows={4} />;
    return (
        <div>
            {answer.ready === false ? <p className="mb-3 rounded-lg border bg-muted px-3 py-2 text-sm">Own web addresses aren&apos;t switched on for this CRM yet. You can prepare them here; ask Unnatify to turn them on. Until then, use a preview link.</p> : null}
            {PLACES.map((place) => {
                const mine = answer.domains.filter((domain) => domain.environment === place.key), mayChange = can.manage && (place.key === "STAGING" || can.publishLive);
                return (
                    <Section key={place.key} layout="split" title={place.title} description={place.description} actions={mayChange ? mine.length < place.most ? <Button type="button" variant="outline" onClick={() => setAdding(place.key)}><Plus />Add address</Button> : undefined : <p className="text-xs text-muted-foreground">{place.key === "LIVE" ? "Only a workspace admin can change live addresses." : "Changing addresses needs full rights to portals."}</p>}>
                        {mine.length ? <ul className="space-y-3">{mine.map((domain) => (
                            <li key={domain.id} className="rounded-lg border bg-card p-3">
                                <div className="flex flex-wrap items-center gap-2">
                                    {domain.status === "CONNECTED" ? <a href={`https://${domain.hostname}`} target="_blank" rel="noreferrer" className="min-w-0 break-all text-sm font-medium text-primary hover:underline">{domain.hostname}</a> : <span className="min-w-0 break-all text-sm font-medium">{domain.hostname}</span>}
                                    <StatusBadge tone={STATUS[domain.status].tone}>{STATUS[domain.status].words}</StatusBadge>
                                    {domain.isMain && mine.length > 1 ? <StatusBadge tone="neutral">Main address</StatusBadge> : null}
                                    <span className="ml-auto flex flex-wrap gap-1.5">
                                        {can.manage ? <Button type="button" variant="outline" size="xs" isLoading={busy === `${domain.id}.check`} onClick={() => run(`${domain.id}.check`, () => portalApi.checkDomain(portalId, domain.id), (now) => now.domains.find((entry) => entry.id === domain.id)?.status === "CONNECTED" ? "The address is connected" : "Checked. The records aren't there yet")}>{busy === `${domain.id}.check` ? null : <RefreshCw />}Check now</Button> : null}
                                        {mayChange && !domain.isMain && domain.status === "CONNECTED" ? <Button type="button" variant="outline" size="xs" disabled={!!busy} onClick={() => run(domain.id, () => portalApi.mainDomain(portalId, domain.id))}>Make it the main one</Button> : null}
                                        {mayChange ? <Button type="button" variant="ghost" size="xs" disabled={!!busy} onClick={() => remove(domain)}>Remove</Button> : null}
                                    </span>
                                </div>
                                {domain.lastError ? <p className={cn("mt-1.5 text-sm", domain.status === "PROBLEM" ? "text-status-danger-foreground" : "font-medium")}>{domain.lastError}</p> : null}
                                {domain.status !== "CONNECTED" ? <div className="mt-2 space-y-1.5">
                                    <p className="text-sm text-muted-foreground">{domain.records.length ? "Add these two records where your domain is managed. It can take a few hours before they are seen everywhere." : "The two DNS records can't be shown, because this CRM has no public web address yet. Ask Unnatify to set it up."}</p>
                                    {domain.records.map((record) => <dl key={`${record.type}.${record.name}`} className="grid gap-x-3 gap-y-1 rounded-md bg-muted px-3 py-2 text-sm sm:grid-cols-[5rem_minmax(0,1fr)_minmax(0,1fr)]">
                                        <div><dt className="text-xs text-muted-foreground">Type</dt><dd className="font-medium">{record.type}</dd></div>
                                        {(["name", "value"] as const).map((part) => <div key={part} className="min-w-0"><dt className="text-xs text-muted-foreground">{part === "name" ? "Name" : "Value"}</dt><dd className="flex items-start gap-1"><code className="min-w-0 flex-1 break-all text-xs leading-6">{record[part]}</code><IconButton label={`Copy the ${part}`} size="icon-xs" onClick={() => copyWords(record[part])}><Copy /></IconButton></dd></div>)}
                                    </dl>)}
                                </div> : null}
                                {domain.checkedAt ? <p className="mt-1.5 text-xs text-muted-foreground">Last checked {formatWorkspaceDateTime(domain.checkedAt)}</p> : null}
                            </li>
                        ))}</ul> : <EmptyState variant="inline" icon={<Globe />} title="No address yet" />}
                    </Section>
                );
            })}
            {adding ? <StandardDialog open maxWidth="xs" title={adding === "LIVE" ? "Add a live address" : "Add a staging address"} onClose={() => setAdding(null)}><AddressForm portalId={portalId} environment={adding} onClose={() => setAdding(null)} onAdded={(now) => { setAnswer(now); setAdding(null); }} /></StandardDialog> : null}
        </div>
    );
}
function AddressForm({ portalId, environment, onAdded, onClose }: { portalId: string; environment: PortalEnvironment; onAdded: (answer: DomainsAnswer) => void; onClose: () => void }) {
    const [hostname, setHostname] = useState(""), [error, setError] = useState<string | null>(null), [busy, setBusy] = useState(false);
    useEditorDismissGuard(!!hostname, busy);
    const add = async (event: React.FormEvent) => {
        event.preventDefault();
        if (!hostname.trim()) { setError("Enter the address"); return; }
        setBusy(true); setError(null);
        try { onAdded(await portalApi.addDomain(portalId, { environment, hostname: hostname.trim() })); } catch (problem) { setError(fieldErrors(problem).hostname ?? saidBy(problem)); setBusy(false); }
    };
    return (
        <form onSubmit={add} noValidate className="space-y-3">
            <FormField id="portal-address" label="Address" required error={error} help="A part of a domain you own. Its two DNS records come next."><Input value={hostname} onChange={(event) => setHostname(event.target.value)} placeholder={environment === "LIVE" ? "apply.yourcompany.com" : "apply-test.yourcompany.com"} maxLength={253} autoCapitalize="none" spellCheck={false} /></FormField>
            <div className="flex justify-end gap-2 pt-1"><Button type="button" variant="outline" onClick={onClose} disabled={busy}>Cancel</Button><Button type="submit" isLoading={busy}>Add address</Button></div>
        </form>
    );
}
