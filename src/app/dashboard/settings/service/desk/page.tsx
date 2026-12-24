"use client";

import { PageHeader } from "@/components/layout/page-header";
import { SettingsSections } from "@/components/layout/settings-sections";
import { SlaPoliciesTab, MacrosTab } from "./deadlines-macros-tabs";
import { KnowledgeBaseTab } from "./knowledge-base-tab";
import { InboundAddressesTab, PrioritiesTab, StatusesTab, TypesTab } from "./list-tabs";
import { QueuesTab } from "./queues-tab";

// Settings › Service desk: eight lists, one tab each. Every tab is a plain table with its Add button
// at the top right; adding and editing happen in a window (settings standard, 24 Dec 2026).
export default function ServiceDeskSettingsPage() {
    return (
        <div className="min-w-0">
            <PageHeader title="Service desk" description="How cases are sorted, who takes them, how fast, and the ready-made replies and articles." />
            <SettingsSections label="Service desk section" sections={[
                { id: "types", label: "Types", content: <TypesTab /> },
                { id: "statuses", label: "Statuses", content: <StatusesTab /> },
                { id: "priorities", label: "Priorities", content: <PrioritiesTab /> },
                { id: "queues", label: "Queues", content: <QueuesTab /> },
                { id: "sla", label: "Case deadlines", content: <SlaPoliciesTab /> },
                { id: "macros", label: "Macros", content: <MacrosTab /> },
                { id: "kb", label: "Knowledge base", content: <KnowledgeBaseTab /> },
                { id: "inbound", label: "Inbound email", content: <InboundAddressesTab /> },
            ]} />
        </div>
    );
}
