"use client";

import { useState } from "react";
import { toast } from "sonner";
import { StandardDialog } from "@/components/common/standard-dialog";
import { TableSkeleton } from "@/components/common/skeletons";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { ChoiceControl } from "./builder/controls";
import { FormWindow, LoadFailed, refuse, useAnswer } from "./payments/shared";

type Channel = "EMAIL" | "SMS" | "WHATSAPP";
type Way = { channel: Channel; ready: boolean; note?: string };
type Choices = { portals: Array<{ id: string; name: string; ways: Way[] }>; sent: Array<{ id: string; portalName: string; channels: Channel[]; createdAt: string; createdByName: string | null; openedAt: string | null; usedAt: string | null }> };
const NAMES: Record<Channel, string> = { EMAIL: "Email", SMS: "SMS", WHATSAPP: "WhatsApp" };

/** From a lead: sends the person the address of a portal, where they sign in with a code. */
export function InviteWindow({ leadId, onClose, onSent }: { leadId: string; onClose: () => void; onSent?: () => void }) {
    const answer = useAnswer<Choices>(`/portals/invitations?leadId=${encodeURIComponent(leadId)}`), { data } = answer;
    if (data?.portals.length) return <InviteForm data={data} leadId={leadId} onClose={onClose} onSent={onSent} />;
    return (
        <StandardDialog open onClose={onClose} title="Send portal link" maxWidth="xs" actions={<Button variant="outline" onClick={onClose}>Close window</Button>}>
            {answer.error ? <LoadFailed answer={answer} /> : data ? <p className="text-sm text-muted-foreground">No portal is live at a connected address yet. Publish one and connect its address under Portals first.</p> : <TableSkeleton rows={3} columns={1} hasToolbar={false} />}
        </StandardDialog>
    );
}

function InviteForm({ data, leadId, onClose, onSent }: { data: Choices; leadId: string; onClose: () => void; onSent?: () => void }) {
    const usual = (id: string | undefined) => data.portals.find((portal) => portal.id === id)?.ways.filter((way) => way.ready).slice(0, 1).map((way) => way.channel) ?? [];
    const [portalId, setPortalId] = useState<string | undefined>(data.portals.length === 1 ? data.portals[0].id : undefined), [channels, setChannels] = useState<Channel[]>(() => usual(data.portals.length === 1 ? data.portals[0].id : undefined));
    const portal = data.portals.find((entry) => entry.id === portalId);
    const save = async () => {
        if (!portalId) refuse("Choose a portal.", {});
        if (!channels.length) refuse("Choose how to send it.", {});
        const { sent, failed } = await apiFetch<{ sent: Channel[]; failed: Array<{ channel: Channel; reason: string }> }>("/portals/invitations", { method: "POST", body: JSON.stringify({ leadId, portalId, channels }) });
        if (!sent.length) refuse(failed.map((entry) => `${NAMES[entry.channel]}: ${entry.reason}`).join(" ") || "The link couldn't be sent.", {});
        toast.success(`Link sent by ${sent.map((channel) => NAMES[channel]).join(" and ")}`);
        for (const entry of failed) toast.error(`${NAMES[entry.channel]}: ${entry.reason}`);
        onSent?.();
    };
    return (
        <FormWindow title="Send portal link" subtitle="They open it, ask for a code and sign in. The link works for 30 days." saveLabel="Send" dirty={false} onClose={onClose} save={save}>
            {() => <>
                <ChoiceControl label="Portal" value={portalId} placeholder="Choose a portal" onChange={(id) => { setPortalId(id); setChannels(usual(id)); }} choices={data.portals.map(({ id, name }) => ({ value: id, label: name }))} />
                {portal ? (
                    <fieldset className="space-y-2">
                        <legend className="mb-1 text-xs font-medium">Send it by</legend>
                        {portal.ways.map(({ channel, ready, note }) => (
                            <label key={channel} className="flex items-start gap-2 text-sm">
                                <Checkbox className="mt-0.5" checked={channels.includes(channel)} disabled={!ready} onCheckedChange={(on) => setChannels((old) => on ? [...old, channel] : old.filter((entry) => entry !== channel))} />
                                <span>{NAMES[channel]}{note ? <span className="block text-xs text-muted-foreground">{note}</span> : null}</span>
                            </label>
                        ))}
                    </fieldset>
                ) : null}
                {data.sent.length ? (
                    <div className="border-t pt-2">
                        <p className="mb-1 text-xs font-medium">Sent before</p>
                        <ul className="space-y-1 text-xs text-muted-foreground">{data.sent.map((entry) => <li key={entry.id}>{formatWorkspaceDateTime(entry.createdAt)}, {entry.portalName}, by {entry.channels.map((channel) => NAMES[channel]).join(" and ")}{entry.createdByName ? `, ${entry.createdByName}` : ""}: {entry.usedAt ? "signed in" : entry.openedAt ? "opened" : "not opened yet"}</li>)}</ul>
                    </div>
                ) : null}
            </>}
        </FormWindow>
    );
}
