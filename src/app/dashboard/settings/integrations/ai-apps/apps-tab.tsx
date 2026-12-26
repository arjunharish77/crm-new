"use client";

import { useState } from "react";
import { Bot } from "lucide-react";
import { useConfirm } from "@/components/common/dialogs-provider";
import { EmptyState } from "@/components/common/empty-state";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { formatWorkspaceDate } from "@/lib/date-format";
import type { AiApp, TabProps } from "./shared";

// Decision 8: only apps on Unnatify's approved list, and of those the ones ticked here.
export function AppsTab({ overview, save, openNotice }: TabProps) {
    const confirm = useConfirm();
    const [busy, setBusy] = useState<string | null>(null);
    const { allowedAppIds, noticeAcceptedAt } = overview.settings;
    const apps = overview.apps.filter((app) => app.isActive);

    const change = async (app: AiApp, allowed: boolean) => {
        if (!allowed && !(await confirm({ title: `Stop using ${app.name}?`, description: "It stops working for everyone here at once. Their connections work again if you tick it again.", confirmLabel: "Stop using it", destructive: true }))) return;
        setBusy(app.id);
        // An app Unnatify has turned off meanwhile can't be sent back.
        const kept = allowedAppIds.filter((id) => id !== app.id && apps.some((other) => other.id === id));
        await save({ allowedAppIds: allowed ? [...kept, app.id] : kept }, allowed ? `${app.name} can be used` : `${app.name} is off`);
        setBusy(null);
    };

    return (
        <div className="max-w-3xl space-y-3">
            <p className="text-sm text-muted-foreground">Tick the apps people may connect. Any other app is refused.</p>
            <Card className="gap-0 overflow-hidden py-0">
                {apps.length ? (
                    <ul className="divide-y">
                        {apps.map((app) => (
                            <li key={app.id}>
                                <label className="flex items-start gap-3 px-3 py-2 text-sm">
                                    <Checkbox className="mt-0.5" checked={allowedAppIds.includes(app.id)} disabled={!noticeAcceptedAt || busy !== null} onCheckedChange={(checked) => void change(app, checked === true)} />
                                    <span className="min-w-0">
                                        <span className="block font-medium">{app.name}</span>
                                        <span className="block text-xs text-muted-foreground">{app.onOwnComputer ? "Runs on the person's own computer." : "Runs on the AI company's servers; used in a browser or on a phone."}</span>
                                    </span>
                                </label>
                            </li>
                        ))}
                    </ul>
                ) : <EmptyState variant="inline" icon={<Bot />} title="No approved apps" description="Unnatify hasn't approved an AI app yet." />}
            </Card>
            <p className="text-sm text-muted-foreground">
                {noticeAcceptedAt ? <>The notice about AI companies was accepted on {formatWorkspaceDate(noticeAcceptedAt)}. </> : <>Accept the notice about AI companies first. </>}
                <Button type="button" variant="link" size="sm" className="h-auto p-0" onClick={openNotice}>Read the notice</Button>
            </p>
        </div>
    );
}
