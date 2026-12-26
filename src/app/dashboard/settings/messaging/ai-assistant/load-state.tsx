"use client";

import { PageHeader } from "@/components/layout/page-header";
import { ErrorState } from "@/components/common/error-state";
import { AI_CONNECTION_TEST } from "@/lib/ai-spend-words";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";

// UI audit 2026-12-16 (AI-01, bug): the page used to return its load-error state from inside
// saveSettings, so a failed load showed "Loading…" forever. The gate below is checked first on every
// render: a load error wins over "no settings yet", and the header stays visible in both states.

export const AI_ASSISTANT_TITLE = "AI assistant";
export const AI_ASSISTANT_DESCRIPTION = "An optional add-on, off by default; nothing in the CRM depends on it. A person starts every AI action and confirms it before anything is sent or saved.";

export type AiSettingsGate = "error" | "loading" | "ready";

export function aiSettingsGate(settings: unknown, loadError: boolean): AiSettingsGate {
    if (loadError) return "error";
    if (!settings) return "loading";
    return "ready";
}

/** What the page shows before its settings are usable: the load error (with retry) or a skeleton. */
export function AiAssistantLoadState({ gate, onRetry }: { gate: Exclude<AiSettingsGate, "ready">; onRetry: () => void }) {
    return (
        <div className="min-w-0 space-y-4">
            <PageHeader title={AI_ASSISTANT_TITLE} description={AI_ASSISTANT_DESCRIPTION} />
            {gate === "error"
                ? <ErrorState title="AI settings couldn't be loaded" description="Check your connection and try again." onRetry={onRetry} />
                : <FormSkeleton rows={4} />}
        </div>
    );
}

export const AI_MODULES = [
    { key: "LEAD", label: "Leads" },
    { key: "OPPORTUNITY", label: "Opportunities" },
    { key: "REPORTS", label: "Reports" },
] as const;

export function aiModuleLabel(key: string): string {
    if (key === AI_CONNECTION_TEST) return "Connection test";
    return AI_MODULES.find((item) => item.key === key)?.label ?? key;
}
