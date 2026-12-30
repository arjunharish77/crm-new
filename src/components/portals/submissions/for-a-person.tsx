"use client";

import { useRef, useState } from "react";
import { Copy } from "lucide-react";
import { toast } from "sonner";
import { FormField } from "@/components/common/form-field";
import { IconButton } from "@/components/ui/icon-button";
import { RecordPicker } from "@/components/common/record-picker";
import { TableSkeleton } from "@/components/common/skeletons";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { ChoiceControl } from "../builder/controls";
import { copyWords } from "../copy-words";
import { FormWindow, LoadFailed, refuse, requestKey, useAnswer, useDoing } from "../payments/shared";
import { fillPath, signInLinkPath, submissionsApi, type FillChoices, type MadeLink, type SignInLinkState } from "./submissions-api";

// What staff do on somebody's part of a portal: a link that signs the person in, and filling something in for them.
// Both begin here and go on at the portal's own address.

/** Opens the portal in a new tab. The tab is there before the answer, or the browser would block it. */
export async function openOnPortal(ask: () => Promise<{ url: string }>) {
    const tab = window.open("", "_blank");
    try {
        const { url } = await ask();
        if (!tab) refuse("Your browser blocked the new tab. Allow it for this page and try again.", {});
        tab.opener = null; tab.location.replace(url);
    } catch (error) { tab?.close(); throw error; }
}

const RULES = "Whoever opens this link is signed in and can do everything on the person's pages. It works once, within 24 hours. Send it to the person yourself, and to nobody else.";
/** The link, this one time: only its fingerprint is kept. */
function Made({ link, name, onClose }: { link: MadeLink; name: string; onClose: () => void }) {
    const { doing, run } = useDoing();
    return (
        <StandardDialog open onClose={onClose} title="Sign-in link" subtitle={name} maxWidth="xs"
            actions={<><Button variant="outline" isLoading={doing === "cancel"} onClick={() => void run("cancel", () => submissionsApi.cancelLink(link.accountId), "Link cancelled", onClose)}>Cancel the link</Button><Button onClick={onClose}>Done</Button></>}>
            <div className="space-y-3">
                <div className="flex items-center gap-2"><Input readOnly value={link.url} aria-label="Sign-in link" onFocus={(event) => event.currentTarget.select()} /><IconButton label="Copy the link" variant="outline" onClick={() => void copyWords(link.url, "Link copied")}><Copy className="size-4" /></IconButton></div>
                <p className="text-sm">Copy it now: it can&apos;t be shown again. It works until {formatWorkspaceDateTime(link.expiresAt)}.</p>
                <p className="text-xs text-muted-foreground">{RULES}</p>
            </div>
        </StandardDialog>
    );
}
/** For somebody who has an account on the portal already. */
export function SignInLinkWindow({ accountId, name, onClose }: { accountId: string; name: string; onClose: () => void }) {
    const answer = useAnswer<SignInLinkState>(signInLinkPath(accountId)), { doing, run } = useDoing(), [made, setMade] = useState<MadeLink | null>(null), link = answer.data?.link;
    if (made) return <Made link={made} name={name} onClose={onClose} />;
    return (
        <StandardDialog open onClose={onClose} title="Sign-in link" subtitle={name} maxWidth="xs"
            actions={<>{link ? <Button variant="outline" isLoading={doing === "cancel"} onClick={() => void run("cancel", () => submissionsApi.cancelLink(accountId), "Link cancelled", answer.load)}>Cancel that link</Button> : <Button variant="outline" onClick={onClose}>Close window</Button>}<Button disabled={!answer.data} isLoading={doing === "make"} onClick={() => void run("make", async () => setMade(await submissionsApi.makeLink(accountId)), null)}>{link ? "Make a new one" : "Make the link"}</Button></>}>
            {answer.error ? <LoadFailed answer={answer} /> : !answer.data ? <TableSkeleton rows={2} columns={1} hasToolbar={false} /> : (
                <div className="space-y-3 text-sm">
                    {link ? <p className="rounded-lg border bg-muted/40 px-3 py-2">A link that {link.createdByName || "an admin"} made on {formatWorkspaceDateTime(link.createdAt)} still works, until {formatWorkspaceDateTime(link.expiresAt)}. A new one ends it.</p> : null}
                    <p>{RULES}</p>
                    <p className="text-muted-foreground">Use it when the code doesn&apos;t reach them. What they agree to after signing in is noted with your name and this link.</p>
                </div>
            )}
        </StandardDialog>
    );
}
/** For a lead: their account on this portal is made when there is none. */
export function LeadLinkWindow({ portalId, onClose }: { portalId: string; onClose: () => void }) {
    const [leadId, setLeadId] = useState(""), [made, setMade] = useState<MadeLink | null>(null), kept = useRef(false);
    if (made) return <Made link={made} name="For the lead you chose" onClose={onClose} />;
    return (
        <FormWindow title="Sign-in link for a lead" saveLabel="Make the link" dirty={false} onClose={() => { if (!kept.current) onClose(); }}
            save={async () => { if (!leadId) refuse("Choose a lead.", { leadId: "Choose a lead" }); const link = await submissionsApi.makeLinkForLead(portalId, leadId); kept.current = true; setMade(link); }}>
            {(errors) => <>
                <FormField id="link-lead" label="Lead" required error={errors.leadId} help="Without an account on this portal, one is made with the email address of the lead."><RecordPicker entity="lead" value={leadId} onChange={(id) => setLeadId(id ?? "")} /></FormField>
                <p className="text-sm text-muted-foreground">{RULES}</p>
            </>}
        </FormWindow>
    );
}

/** Starts something for a lead, or goes on with what is there, in the portal's own form. */
export function FillForWindow({ portalId, onClose, onStarted }: { portalId: string; onClose: () => void; onStarted: () => void }) {
    const answer = useAnswer<FillChoices>(fillPath(portalId)), { data } = answer;
    if (data?.forms.length) return <FillForForm portalId={portalId} data={data} onClose={onClose} onStarted={onStarted} />;
    return <StandardDialog open onClose={onClose} title="Fill in for somebody" maxWidth="xs" actions={<Button variant="outline" onClick={onClose}>Close window</Button>}>{answer.error ? <LoadFailed answer={answer} /> : data ? <p className="text-sm text-muted-foreground">This portal has no form to fill in yet.</p> : <TableSkeleton rows={3} columns={1} hasToolbar={false} />}</StandardDialog>;
}
function FillForForm({ portalId, data, onClose, onStarted }: { portalId: string; data: FillChoices; onClose: () => void; onStarted: () => void }) {
    const [leadId, setLeadId] = useState(""), [formId, setFormId] = useState(data.forms[0].id), [programId, setProgramId] = useState<string | undefined>(), [intakeId, setIntakeId] = useState<string | undefined>(), [courseId, setCourseId] = useState<string | undefined>(), key = useRef(requestKey());
    const programme = data.programmes?.find((entry) => entry.id === programId), intakes = programme?.intakes.filter((entry) => entry.isOpen) ?? [];
    const save = async () => {
        if (!leadId) refuse("Choose a lead.", { leadId: "Choose a lead" });
        if (data.programmes && !programId) refuse("Choose the programme.", { programId: "Choose the programme" });
        await openOnPortal(() => submissionsApi.startFor(portalId, { leadId, formId, programId: programId ?? null, intakeId: intakeId ?? null, courseId: courseId ?? null, requestKey: key.current }));
        toast.success("Opened in a new tab"); onStarted();
    };
    return (
        <FormWindow title="Fill in for somebody" subtitle={`It opens the portal's own form in a new tab. If they have this ${data.words.one} already, you go on with that one.`} saveLabel="Open the form" dirty={!!leadId} onClose={onClose} save={save}>
            {(errors) => <>
                <FormField id="fill-lead" label="Lead" required error={errors.leadId}><RecordPicker entity="lead" value={leadId} onChange={(id) => setLeadId(id ?? "")} /></FormField>
                {data.forms.length > 1 ? <ChoiceControl label="Form" value={formId} onChange={(id) => id && setFormId(id)} choices={data.forms.map(({ id, name }) => ({ value: id, label: name }))} /> : null}
                {data.programmes ? <ChoiceControl label="Programme" value={programId} placeholder="Choose a programme" onChange={(id) => { setProgramId(id); setIntakeId(undefined); setCourseId(undefined); }} choices={data.programmes.map(({ id, name, university }) => ({ value: id, label: [name, university].filter(Boolean).join(", ") }))} /> : null}
                {errors.programId ? <p className="text-xs text-destructive">{errors.programId}</p> : null}
                {intakes.length ? <ChoiceControl label="Intake" value={intakeId} none="Choose later" onChange={setIntakeId} choices={intakes.map(({ id, name }) => ({ value: id, label: name }))} /> : null}
                {errors.intakeId ? <p className="text-xs text-destructive">{errors.intakeId}</p> : null}
                {programme?.courses.length ? <ChoiceControl label="Course" value={courseId} none="None" onChange={setCourseId} choices={programme.courses.map(({ id, name }) => ({ value: id, label: name }))} /> : null}
            </>}
        </FormWindow>
    );
}
