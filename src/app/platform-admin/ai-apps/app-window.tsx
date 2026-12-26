"use client";

import { useState } from "react";
import { FormField } from "@/components/common/form-field";
import { StandardDialog } from "@/components/common/standard-dialog";
import { OptionSelect } from "@/components/communications/shared/option-select";
import { UnsavedGuard, differs } from "@/app/dashboard/settings/components/unsaved-guard";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import type { McpAppRow } from "@/lib/mcp/app-rules";

export type PlatformApp = McpAppRow & { rangesArePublished: boolean; addressRangesReadAt: string | null; openConnections: number };

const lines = (text: string) => text.split(/[\n,]+/).map((line) => line.trim()).filter(Boolean);
const draftOf = (app: PlatformApp | null) => ({
    name: app?.name ?? "", clientId: app?.clientId ?? "", clientIdRule: app?.clientIdRule ?? "EXACT", redirectUris: app?.redirectUris.join("\n") ?? "",
    loopback: app?.loopback ?? false, addressRanges: app?.addressRanges.join("\n") ?? "", isActive: app?.isActive ?? true, reason: "",
});

/** Add or edit an approved app. The server checks every address again and says what is wrong in words. */
export function AppWindow({ app, saving, onClose, onSave }: { app: PlatformApp | null; saving: boolean; onClose: () => void; onSave: (body: Record<string, unknown>) => Promise<void> }) {
    const [opened] = useState(() => draftOf(app));
    const [draft, setDraft] = useState(opened);
    const set = (change: Partial<typeof draft>) => setDraft((current) => ({ ...current, ...change }));
    const ready = draft.name.trim().length > 1 && draft.clientId.trim() !== "" && draft.reason.trim().length >= 5 && differs(draft, { ...opened, reason: draft.reason });
    const submit = () => onSave({ ...draft, redirectUris: lines(draft.redirectUris), addressRanges: app?.rangesArePublished ? app.addressRanges : lines(draft.addressRanges) });
    const tick = (key: "loopback" | "isActive", label: string, note: string) => (
        <label className="flex items-start gap-2 text-sm">
            <Checkbox className="mt-0.5" checked={draft[key]} onCheckedChange={(checked) => set({ [key]: checked === true })} />
            <span><span className="block font-medium">{label}</span><span className="block text-xs text-muted-foreground">{note}</span></span>
        </label>
    );
    return (
        <StandardDialog
            open
            onClose={onClose}
            maxWidth="md"
            title={app ? `Edit ${app.name}` : "Add an AI app"}
            subtitle="Take the addresses from the app maker's own documentation."
            actions={<><Button variant="outline" onClick={onClose} disabled={saving}>Cancel</Button><Button onClick={() => void submit()} disabled={!ready} isLoading={saving}>{app ? "Save app" : "Add app"}</Button></>}
        >
            <UnsavedGuard dirty={differs(draft, opened)} pending={saving} />
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                <FormField id="ai-app-name" label="Name" required help="People see it when they allow the app."><Input value={draft.name} maxLength={60} onChange={(event) => set({ name: event.target.value })} /></FormField>
                <FormField id="ai-app-rule" label="Identity address matches"><OptionSelect disabled={!!app?.openConnections} value={draft.clientIdRule} onValueChange={(value) => set({ clientIdRule: value as McpAppRow["clientIdRule"] })} options={[{ value: "EXACT", label: "Exactly this address" }, { value: "UNDER", label: "Everything under this address" }]} /></FormField>
                <FormField id="ai-app-identity" className="md:col-span-2" label="Identity address" required help={app?.openConnections ? "Can't change while people are connected with this app." : "A full https address that only this app uses."}><Input value={draft.clientId} maxLength={500} disabled={!!app?.openConnections} onChange={(event) => set({ clientId: event.target.value })} /></FormField>
                <FormField id="ai-app-return" label="Return addresses" help="One on each line, exactly as the app sends them. No patterns."><Textarea rows={4} value={draft.redirectUris} onChange={(event) => set({ redirectUris: event.target.value })} /></FormField>
                <FormField id="ai-app-ranges" label="Server address ranges" help={app?.rangesArePublished ? `Read from the list its maker publishes${app.addressRangesReadAt ? `, last on ${formatWorkspaceDateTime(app.addressRangesReadAt)}` : "; not read yet"}.` : "One on each line, such as 160.79.104.0/21. Needed only for workspaces limited to approved networks."}>
                    <Textarea rows={4} value={draft.addressRanges} disabled={app?.rangesArePublished} onChange={(event) => set({ addressRanges: event.target.value })} />
                </FormField>
                {tick("loopback", "Runs on the person's own computer", "Sends people back to their own computer after sign-in.")}
                {tick("isActive", "On", "Workspaces can choose it. Off stops it everywhere.")}
                <FormField id="ai-app-reason" className="md:col-span-2" label="Reason" required help="At least 5 characters. Recorded in the platform audit log."><Input value={draft.reason} maxLength={500} onChange={(event) => set({ reason: event.target.value })} /></FormField>
            </div>
        </StandardDialog>
    );
}
