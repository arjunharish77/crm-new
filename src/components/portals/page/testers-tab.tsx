"use client";

import { useEffect, useState } from "react";
import { Plus, UserRoundCheck } from "lucide-react";
import { toast } from "sonner";
import { useConfirm } from "@/components/common/dialogs-provider";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { FormField } from "@/components/common/form-field";
import { Section } from "@/components/common/section";
import { TableSkeleton } from "@/components/common/skeletons";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useEditorDismissGuard } from "@/hooks/use-editor-dismiss-guard";
import { fieldErrors, portalApi, saidBy, type PortalTester } from "../portal-api";

export function TestersTab({ portalId, canChange }: { portalId: string; canChange: boolean }) {
    const confirm = useConfirm(), [testers, setTesters] = useState<PortalTester[] | null>(null), [error, setError] = useState<string | null>(null), [round, setRound] = useState(0), [adding, setAdding] = useState(false);
    useEffect(() => {
        let left = false;
        portalApi.testers(portalId).then((answer) => { if (!left) { setTesters(answer.testers); setError(null); } }).catch((problem) => { if (!left) setError(saidBy(problem)); });
        return () => { left = true; };
    }, [portalId, round]);
    const remove = async (tester: PortalTester) => {
        if (!(await confirm({ title: `Remove ${tester.name}?`, description: "They can't sign in on staging any more.", confirmLabel: "Remove", destructive: true }))) return;
        try { setTesters((await portalApi.removeTester(portalId, tester.id)).testers); } catch (problem) { toast.error(saidBy(problem)); }
    };
    return (
        <Section title="Testers" description="Only these people can sign in on staging, and only they get its messages. What they send in is marked as a test and makes no lead." actions={canChange ? <Button type="button" variant="outline" onClick={() => setAdding(true)}><Plus />Add tester</Button> : undefined}>
            {error && !testers ? <ErrorState variant="inline" description={error} onRetry={() => setRound((now) => now + 1)} /> : !testers ? <TableSkeleton rows={3} /> : !testers.length ? <EmptyState variant="inline" icon={<UserRoundCheck />} title="No testers yet" description="Add yourself to try the portal on staging as a visitor." /> : (
                <Table><TableHeader><TableRow><TableHead>Name</TableHead><TableHead className="max-sm:hidden">Email</TableHead><TableHead className="max-sm:hidden">Phone</TableHead>{canChange ? <TableHead className="w-24"><span className="sr-only">Actions</span></TableHead> : null}</TableRow></TableHeader>
                    <TableBody>{testers.map((tester) => <TableRow key={tester.id}><TableCell className="font-medium">{tester.name}<span className="block break-all text-xs font-normal text-muted-foreground sm:hidden">{[tester.email, tester.phone].filter(Boolean).join(", ")}</span></TableCell><TableCell className="max-sm:hidden">{tester.email || "—"}</TableCell><TableCell className="max-sm:hidden">{tester.phone || "—"}</TableCell>{canChange ? <TableCell className="text-right"><Button type="button" variant="ghost" size="xs" aria-label={`Remove ${tester.name}`} onClick={() => remove(tester)}>Remove</Button></TableCell> : null}</TableRow>)}</TableBody></Table>
            )}
            {adding ? <StandardDialog open maxWidth="xs" title="Add tester" onClose={() => setAdding(false)}><TesterForm portalId={portalId} onClose={() => setAdding(false)} onAdded={(list) => { setTesters(list); setAdding(false); toast.success("Tester added"); }} /></StandardDialog> : null}
        </Section>
    );
}
function TesterForm({ portalId, onAdded, onClose }: { portalId: string; onAdded: (testers: PortalTester[]) => void; onClose: () => void }) {
    const [values, setValues] = useState({ name: "", email: "", phone: "" }), [fields, setFields] = useState<Record<string, string>>({}), [error, setError] = useState<string | null>(null), [busy, setBusy] = useState(false);
    useEditorDismissGuard(Object.values(values).some(Boolean), busy);
    const set = (key: keyof typeof values) => (event: { target: { value: string } }) => setValues((now) => ({ ...now, [key]: event.target.value }));
    const add = async (event: React.FormEvent) => {
        event.preventDefault(); setError(null);
        const wrong = { ...(values.name.trim() ? {} : { name: "Write a name" }), ...(values.email.trim() || values.phone.trim() ? {} : { email: "Enter an email or a phone number" }) };
        setFields(wrong);
        if (Object.keys(wrong).length) return;
        setBusy(true);
        try { onAdded((await portalApi.addTester(portalId, { name: values.name.trim(), ...(values.email.trim() ? { email: values.email.trim() } : {}), ...(values.phone.trim() ? { phone: values.phone.trim() } : {}) })).testers); }
        catch (problem) { setFields(fieldErrors(problem)); setError(saidBy(problem)); setBusy(false); }
    };
    return (
        <form onSubmit={add} noValidate className="space-y-3">
            {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
            <FormField id="tester-name" label="Name" required error={fields.name}><Input value={values.name} onChange={set("name")} maxLength={120} /></FormField>
            <FormField id="tester-email" label="Email" error={fields.email}><Input type="email" value={values.email} onChange={set("email")} maxLength={254} /></FormField>
            <FormField id="tester-phone" label="Phone" error={fields.phone}><Input type="tel" value={values.phone} onChange={set("phone")} maxLength={30} /></FormField>
            <div className="flex justify-end gap-2 pt-1"><Button type="button" variant="outline" onClick={onClose} disabled={busy}>Cancel</Button><Button type="submit" isLoading={busy}>Add tester</Button></div>
        </form>
    );
}
