"use client";

import { PageTabs, type PageTab } from "@/components/common/page-tabs";

export type WorkspaceTabDef<T extends string = string> = Pick<PageTab<T>, "value" | "label">;

// The tab row of a lead or opportunity (UI/UX plan §10.7): the same tabs as every page, arrow keys
// included. Each page keeps its own tabs and counts, and wraps the open one in WorkspaceTabPanel.
export function WorkspaceTabs<T extends string>({ tabs, value, onChange }: {
  tabs: Array<WorkspaceTabDef<T>>;
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <div className="border-b bg-card px-2">
      <PageTabs label="Record workspace sections" tabs={tabs} value={value} onChange={onChange} className="gap-0 shadow-none" />
    </div>
  );
}

export function WorkspaceTabPanel({ value, children }: { value: string; children: React.ReactNode }) {
  return <div role="tabpanel" aria-labelledby={`tab-${value}`} className="p-3 md:p-4">{children}</div>;
}
