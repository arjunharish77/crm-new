"use client";

import { useState } from "react";
import { Copy } from "lucide-react";
import { toast } from "sonner";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { apiFetch } from "@/lib/api";
import type { Connection, Webhook } from "./types";

type Saved = { id: string; webhookPath: string; verifyToken?: string };

/** Connects a Meta account, or replaces the keys of one (`connection`). Keys go in and never come back. */
export function ConnectDialog({ connection, onClose, onSaved }: { connection: Connection | null; onClose: () => void; onSaved: (webhook: Webhook | null) => void }) {
    const [name, setName] = useState(connection?.name ?? "WhatsApp");
    const [accountId, setAccountId] = useState(connection?.accountId ?? "");
    const [accessToken, setAccessToken] = useState("");
    const [appSecret, setAppSecret] = useState("");
    const [appId, setAppId] = useState(connection?.appId ?? "");
    const [error, setError] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);
    const accountValid = /^\d{5,30}$/.test(accountId.trim());
    const appIdValid = !appId.trim() || /^\d{5,30}$/.test(appId.trim());
    // Sent only when it changed; emptied, it is taken away. The other keys stay as they are either way.
    const appIdChanged = appId.trim() !== (connection?.appId ?? "");
    const ready = !!name.trim() && appIdValid && (connection
        ? name.trim() !== connection.name || !!accessToken.trim() || !!appSecret.trim() || appIdChanged
        : accountValid && !!accessToken.trim() && !!appSecret.trim());

    const save = async () => {
        if (!ready || saving) return;
        setSaving(true);
        setError(null);
        try {
            const keys = { ...(accessToken.trim() ? { accessToken: accessToken.trim() } : {}), ...(appSecret.trim() ? { appSecret: appSecret.trim() } : {}), ...(appIdChanged ? { appId: appId.trim() } : {}) };
            const saved = await apiFetch<Saved>(`/communications/whatsapp/connections${connection ? `/${connection.id}` : ""}`, connection
                ? { method: "PATCH", body: JSON.stringify({ name: name.trim(), ...keys }) }
                : { method: "POST", body: JSON.stringify({ name: name.trim(), accountId: accountId.trim(), ...keys }) });
            onSaved(saved.verifyToken ? { path: saved.webhookPath, verifyToken: saved.verifyToken } : null);
        } catch (failure) {
            setError((failure as Error)?.message || "The account couldn't be saved");
        } finally {
            setSaving(false);
        }
    };

    return (
        <StandardDialog
            open onClose={onClose} title={connection ? `Edit ${connection.name}` : "Connect a WhatsApp Business account"}
            subtitle={connection ? "Leave a key empty to keep the one that is saved." : "Copy these from your app in Meta for Developers. The CRM checks them with Meta before saving."}
            actions={<><Button variant="outline" onClick={onClose}>Cancel</Button><Button type="submit" form="whatsapp-connect" disabled={!ready || saving}>{saving ? "Checking with Meta…" : connection ? "Save" : "Connect"}</Button></>}
        >
            <form id="whatsapp-connect" autoComplete="off" className="space-y-4" onSubmit={(event) => { event.preventDefault(); void save(); }}>
                {error ? <p role="alert" className="rounded-md border border-status-danger bg-status-danger/40 px-3 py-2 text-sm">{error}</p> : null}
                <Field id="whatsapp-name" label="Name" hint="Only your team sees this."><Input id="whatsapp-name" value={name} maxLength={80} onChange={(event) => setName(event.target.value)} /></Field>
                <Field id="whatsapp-account" label="Messaging account ID" hint={connection ? "To use another account, connect it separately." : "On Meta's API Setup page. Also called the WhatsApp Business account ID. Digits only, and not the phone number ID."}>
                    <Input id="whatsapp-account" inputMode="numeric" value={accountId} disabled={!!connection} aria-invalid={(!!accountId && !accountValid) || undefined} onChange={(event) => setAccountId(event.target.value)} />
                </Field>
                <Field id="whatsapp-token" label="Access token" hint="A permanent token from a system user, with whatsapp_business_messaging and whatsapp_business_management. The token on the API Setup page ends after a day.">
                    <Input id="whatsapp-token" type="password" autoComplete="new-password" value={accessToken} onChange={(event) => setAccessToken(event.target.value)} />
                </Field>
                <Field id="whatsapp-secret" label="App secret" hint="App settings › Basic. It proves that incoming messages really come from Meta.">
                    <Input id="whatsapp-secret" type="password" autoComplete="new-password" value={appSecret} onChange={(event) => setAppSecret(event.target.value)} />
                </Field>
                <Field id="whatsapp-app-id" label="App ID (optional)" hint="At the top of the app's page in Meta for Developers, digits only. Needed to write templates with a picture, video or file on top here.">
                    <Input id="whatsapp-app-id" inputMode="numeric" value={appId} aria-invalid={!appIdValid || undefined} onChange={(event) => setAppId(event.target.value)} />
                </Field>
            </form>
        </StandardDialog>
    );
}

function Field({ id, label, hint, children }: { id: string; label: string; hint: string; children: React.ReactNode }) {
    return <div className="space-y-1.5"><Label htmlFor={id}>{label}</Label>{children}<p className="text-sm text-muted-foreground">{hint}</p></div>;
}

/** The two values Meta asks for. The token is shown this once; a new one can be made later. */
export function WebhookDialog({ webhook, onClose }: { webhook: Webhook; onClose: () => void }) {
    return (
        <StandardDialog open onClose={onClose} title="Finish in Meta" subtitle="Messages reach the CRM only after this step." actions={<Button onClick={onClose}>I&apos;ve added these in Meta</Button>}>
            <div className="space-y-4">
                <ol className="list-decimal space-y-1 pl-5 text-sm">
                    <li>In your Meta app, open WhatsApp › Configuration and choose Edit next to Webhook.</li>
                    <li>Paste both values below, then choose Verify and save.</li>
                    <li>Under Webhook fields, subscribe to <span className="font-medium">messages</span>.</li>
                </ol>
                <CopyField id="whatsapp-callback" label="Callback URL" value={`${window.location.origin}${webhook.path}`} />
                <CopyField id="whatsapp-verify" label="Verify token" value={webhook.verifyToken} />
                <p className="text-sm text-muted-foreground">The verify token isn&apos;t shown again. If you lose it, make a new one from the account&apos;s menu.</p>
            </div>
        </StandardDialog>
    );
}

export function CopyField({ id, label, value }: { id: string; label: string; value: string }) {
    const copy = () => navigator.clipboard.writeText(value).then(() => toast.success(`${label} copied`), () => toast.error("Couldn't copy. Select the text and copy it yourself."));
    return (
        <div className="space-y-1.5">
            <Label htmlFor={id}>{label}</Label>
            <div className="flex items-center gap-1"><Input id={id} readOnly value={value} className="font-mono text-xs" onFocus={(event) => event.target.select()} /><IconButton type="button" label={`Copy ${label.toLowerCase()}`} onClick={() => void copy()}><Copy className="size-4" /></IconButton></div>
        </div>
    );
}
