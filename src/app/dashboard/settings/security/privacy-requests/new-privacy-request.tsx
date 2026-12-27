'use client';

import React, { useState } from 'react';
import { toast } from 'sonner';
import { apiFetch } from '@/lib/api';
import { CLOSED_LEAD } from '@/lib/closed-links';
import { formatWorkspaceDate } from '@/lib/date-format';
import { formatCount } from '@/lib/display/format';
import type { PrivacyLead, PrivacyRequestResult } from '@/lib/privacy-requests';
import { useConfirm } from '@/components/common/dialogs-provider';
import { StandardDialog } from '@/components/common/standard-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';

const leadCount = (count: number) => `${formatCount(count)} ${count === 1 ? 'lead' : 'leads'}`;

function noteOf(lead: PrivacyLead) {
    if (lead.state === 'RECYCLE_BIN') return 'In the recycle bin';
    if (lead.mergedElsewhere) return "Merged into a lead with another email, which isn't covered";
    if (lead.state === 'MERGED') return 'Merged into another lead of this list';
    return null;
}

/** Two steps: find the leads with this email, then export or delete exactly those. */
export function NewPrivacyRequest({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
    const confirm = useConfirm();
    const [email, setEmail] = useState('');
    const [type, setType] = useState<'EXPORT' | 'DELETE'>('EXPORT');
    const [leads, setLeads] = useState<PrivacyLead[] | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);

    const find = async (changed?: string) => {
        setBusy(true);
        setNotice(null);
        try {
            const found = await apiFetch<{ leads: PrivacyLead[] }>('/governance/gdpr/find', { method: 'POST', body: JSON.stringify({ contactEmail: email }) });
            setLeads(found.leads);
            setNotice(changed ?? null);
        } catch (err: any) {
            setLeads(null);
            setNotice(err?.message || "The leads couldn't be found. Try again.");
        } finally {
            setBusy(false);
        }
    };

    const start = async () => {
        if (!leads) return;
        const count = leads.length;
        const address = email.trim().toLowerCase();
        if (type === 'DELETE' && !(await confirm({
            title: `Delete ${leadCount(count)} for good?`,
            description: `${count === 1 ? 'The lead' : `All ${leadCount(count)}`} with this email ${count === 1 ? 'goes, with its' : 'go, with their'} opportunities, activities, tasks, notes, messages and files. This can't be undone.`,
            confirmLabel: `Delete ${leadCount(count)}`,
            destructive: true,
            typedConfirmation: address,
        }))) return;

        setBusy(true);
        setNotice(null);
        try {
            const result = await apiFetch<{ status: string; leads: PrivacyRequestResult['leads'] }>('/governance/gdpr/request', {
                method: 'POST',
                body: JSON.stringify({ contactEmail: email, type, leadIds: leads.map((lead) => lead.id) }),
            });
            const deleted = result.leads.filter((lead) => lead.status === 'COMPLETED').length;
            if (type === 'EXPORT') toast.success('The file is ready. Download it from the list.');
            else if (deleted === count) toast.success(`${leadCount(count)} deleted`);
            else toast.warning(`${formatCount(deleted)} of ${leadCount(count)} fully deleted. The list says what was kept.`);
            onDone();
            onClose();
        } catch (err: any) {
            // The leads changed since they were shown: nothing was done, look again.
            if (err?.status === 409) return void find(err.message);
            setNotice(err?.message || "The request couldn't be completed. Try again.");
            onDone();
        } finally {
            setBusy(false);
        }
    };

    const back = () => { setLeads(null); setNotice(null); };
    const close = () => { if (!busy) onClose(); };

    return (
        <StandardDialog
            open
            onClose={close}
            title="New privacy request"
            subtitle={leads ? `${leadCount(leads.length)} with ${email.trim()}` : undefined}
            maxWidth="sm"
            actions={leads ? (
                <>
                    <Button variant="outline" onClick={back} disabled={busy}>Back</Button>
                    <Button variant={type === 'DELETE' ? 'destructive' : 'default'} onClick={start} isLoading={busy}>
                        {type === 'DELETE' ? `Delete ${leadCount(leads.length)}` : `Export ${leadCount(leads.length)}`}
                    </Button>
                </>
            ) : (
                <>
                    <Button variant="outline" onClick={close} disabled={busy}>Cancel</Button>
                    <Button onClick={() => void find()} isLoading={busy} disabled={!email.trim()}>Find leads</Button>
                </>
            )}
        >
            <div className="flex flex-col gap-3 pb-1 text-sm">
                {notice ? <p role="alert" className="text-destructive">{notice}</p> : null}
                {leads ? (
                    <>
                        <div className="overflow-hidden rounded-xl border bg-card">
                            <Table data-phone-cards>
                                <TableHeader>
                                    <TableRow>
                                        <TableHead>Lead</TableHead>
                                        <TableHead>Created</TableHead>
                                        <TableHead>Owner</TableHead>
                                        <TableHead className="text-right">Opportunities</TableHead>
                                    </TableRow>
                                </TableHeader>
                                <TableBody>
                                    {leads.map((lead) => (
                                        <TableRow key={lead.id}>
                                            <TableCell className="max-w-[16rem] whitespace-normal break-words">
                                                {lead.closed ? <span className="text-muted-foreground">{CLOSED_LEAD}</span> : lead.name || <span className="text-muted-foreground">Name hidden or empty</span>}
                                                {noteOf(lead) ? <div className="text-xs text-muted-foreground">{noteOf(lead)}</div> : null}
                                                {lead.email && lead.email.trim().toLowerCase() !== email.trim().toLowerCase() ? <div className="text-xs text-muted-foreground">Its own email: {lead.email}</div> : null}
                                            </TableCell>
                                            <TableCell data-label="Created">{lead.createdAt ? formatWorkspaceDate(lead.createdAt) : '–'}</TableCell>
                                            <TableCell data-label="Owner" className="max-w-[10rem] truncate">{lead.ownerName ?? '–'}</TableCell>
                                            <TableCell data-label="Opportunities" className="text-right tabular-nums">{lead.opportunities === null ? '–' : formatCount(lead.opportunities)}</TableCell>
                                        </TableRow>
                                    ))}
                                </TableBody>
                            </Table>
                        </div>
                        {type === 'DELETE' ? (
                            <p className="text-muted-foreground">Deleted for good: {leads.length === 1 ? 'this lead with its' : 'these leads with their'} opportunities, activities, tasks, notes, messages and files. Applications, cases and call records stay in the CRM. If &quot;Do not contact&quot; is on, the email and phone number stay on the do-not-contact list, so nobody writes to them again by mistake.</p>
                        ) : (
                            <p className="text-muted-foreground">One file is made with everything about {leads.length === 1 ? 'this lead' : 'these leads'}: opportunities, activities, tasks, notes and messages.</p>
                        )}
                    </>
                ) : (
                    <>
                        <p className="text-muted-foreground">Enter the email of the person who asked. Next you see every lead with that email, also merged leads and those in the recycle bin.</p>
                        <div className="space-y-1">
                            <Label htmlFor="gdpr-email">Contact email</Label>
                            <Input
                                id="gdpr-email"
                                type="email"
                                value={email}
                                autoComplete="off"
                                onChange={(event) => setEmail(event.target.value)}
                                onKeyDown={(event) => { if (event.key === 'Enter' && email.trim() && !busy) void find(); }}
                                placeholder="demo.student1@example.com"
                            />
                        </div>
                        <div className="space-y-2">
                            <Label>Request type</Label>
                            <RadioGroup value={type} onValueChange={(value) => setType(value as 'EXPORT' | 'DELETE')} aria-label="Request type">
                                <label className="flex items-center gap-2 text-sm">
                                    <RadioGroupItem value="EXPORT" id="gdpr-type-export" />
                                    Export their data
                                </label>
                                <label className="flex items-center gap-2 text-sm">
                                    <RadioGroupItem value="DELETE" id="gdpr-type-delete" />
                                    Delete their data (can&apos;t be undone)
                                </label>
                            </RadioGroup>
                        </div>
                    </>
                )}
            </div>
        </StandardDialog>
    );
}
