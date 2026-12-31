"use client";

import { useState } from "react";
import { FormField } from "@/components/common/form-field";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Segmented } from "@/components/ui/segmented";
import { UnsavedGuard } from "@/app/dashboard/settings/components/unsaved-guard";
import { apiFetch } from "@/lib/api";
import { API, send, words, type ConnectionShown } from "./shared";

type Kind = ConnectionShown["kind"];
type Box = { name: string; label: string; secret?: boolean; help?: string };
const BOXES: Record<Kind, Box[]> = {
    META: [
        { name: "appId", label: "App ID", help: "At the top of your app on developers.facebook.com." },
        { name: "appSecret", label: "App secret", secret: true, help: "In the app under App settings, Basic." },
        { name: "accessToken", label: "Access token", secret: true, help: "Of a system user in Business settings, with the page assigned to it. Rights: leads_retrieval, pages_show_list, pages_read_engagement, pages_manage_metadata, and ads_read for costs. For results also assign your dataset to it." },
    ],
    GOOGLE_ADS: [
        { name: "managerId", label: "Google Ads account number", help: "Of the manager account, ten digits." },
        { name: "developerToken", label: "Developer token", secret: true, help: "In the manager account under API Center. Google has to approve it." },
        { name: "clientId", label: "Client ID", help: "Of an OAuth client in Google Cloud." },
        { name: "clientSecret", label: "Client secret", secret: true },
        { name: "refreshToken", label: "Refresh token", secret: true, help: "Made with that client for somebody who can open the ad account. Rights: Google Ads, and for results also the Data Manager API." },
    ],
};

/** Connects a Meta app or Google Ads, or changes the connection. Keys are tried before they are kept, and never shown again. */
export function ConnectionWindow({ connection, kind: first = "META", onClose, onSaved }: { connection: ConnectionShown | null; kind?: Kind; onClose: () => void; onSaved: (connections: ConnectionShown[], id: string) => void }) {
    const [kind, setKind] = useState<Kind>(connection?.kind ?? first), [name, setName] = useState(connection?.name ?? "");
    const [values, setValues] = useState<Record<string, string>>(connection ? { appId: connection.config.appId ?? "", managerId: connection.config.managerId ?? "", clientId: connection.config.clientId ?? "" } : {});
    const [saving, setSaving] = useState(false), [failure, setFailure] = useState<string | null>(null), [touched, setTouched] = useState(false);
    const boxes = BOXES[kind], ready = name.trim() && boxes.every((box) => values[box.name]?.trim() || (box.secret && connection));
    const save = async () => {
        if (!ready || saving) return;
        setSaving(true); setFailure(null);
        const open = boxes.filter((box) => !box.secret), secret = boxes.filter((box) => box.secret && values[box.name]?.trim());
        try {
            const body = { kind, name, ...Object.fromEntries(open.map((box) => [box.name, values[box.name]])), keys: Object.fromEntries(secret.map((box) => [box.name, values[box.name]])) };
            const answer = await apiFetch<{ id: string; connections: ConnectionShown[] }>(connection ? `${API}/connections/${connection.id}` : `${API}/connections`, send(connection ? "PUT" : "POST", body));
            onSaved(answer.connections, answer.id);
        } catch (error) { setFailure(words(error, "The connection couldn't be saved.")); setSaving(false); }
    };
    return (
        <StandardDialog open onClose={onClose} title={connection ? "Edit connection" : "Add connection"} subtitle={kind === "GOOGLE_ADS" ? "Only to read what your ads cost. Google's leads come without it." : "Your own Meta app: its lead forms, and what its ads cost."} actions={<>
            <Button variant="outline" onClick={onClose} disabled={saving}>Cancel</Button>
            <Button onClick={() => void save()} isLoading={saving} disabled={!ready}>{connection ? "Save changes" : "Add connection"}</Button>
        </>}>
            <UnsavedGuard dirty={touched} pending={saving} />
            <form className="space-y-3" autoComplete="off" onSubmit={(event) => { event.preventDefault(); void save(); }}>
                {connection ? null : <Segmented<Kind> label="Which account" value={kind} onChange={(next) => { setKind(next); setFailure(null); }} options={[{ value: "META", label: "Meta" }, { value: "GOOGLE_ADS", label: "Google Ads" }]} />}
                <FormField id="connection-name" label="Name" required><Input value={name} maxLength={120} onChange={(event) => { setName(event.target.value); setTouched(true); }} /></FormField>
                {boxes.map((box) => (
                    <FormField key={`${kind}-${box.name}`} id={`connection-${box.name}`} label={box.label} required={!(box.secret && connection)} help={box.secret && connection ? "Saved. Leave empty to keep it." : box.help}>
                        <Input type={box.secret ? "password" : "text"} autoComplete={box.secret ? "new-password" : "off"} spellCheck={false} value={values[box.name] ?? ""} onChange={(event) => { setValues({ ...values, [box.name]: event.target.value }); setTouched(true); }} />
                    </FormField>
                ))}
                {failure ? <p role="alert" className="text-sm text-destructive">{failure}</p> : null}
                <button type="submit" hidden aria-hidden tabIndex={-1} />
            </form>
        </StandardDialog>
    );
}
