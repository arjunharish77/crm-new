"use client";

import { PageHeader } from "@/components/layout/page-header";
import { ErrorState } from "@/components/common/error-state";
import { AI_CONNECTION_TEST } from "@/lib/ai-spend-words";
import { AI_RECORD_ACTIONS, AI_RECORD_WORKFLOWS } from "@/lib/ai-workflows";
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

// What a request is filed under in the usage log: the AI action somebody ran, or the page's own test.
const AI_USAGE_NAMES: Record<string, string> = {
    [AI_CONNECTION_TEST]: "Connection test",
    DRAFT_COMMUNICATION: "Draft a message",
    NL_REPORT: "Report from a question",
    ...Object.fromEntries([...AI_MODULES, ...AI_RECORD_ACTIONS, ...AI_RECORD_WORKFLOWS].map((item) => [item.key, item.label])),
};

/** The plain name of a logged AI feature. A name we don't know (an old one) reads as words, never as code. */
export function aiModuleLabel(key: string): string {
    const known = AI_USAGE_NAMES[key];
    if (known) return known;
    const words = String(key ?? "").replace(/[_\s]+/g, " ").trim().toLowerCase();
    return words ? words[0].toUpperCase() + words.slice(1) : "Other";
}
