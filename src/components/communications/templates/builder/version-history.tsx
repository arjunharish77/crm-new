"use client";

import { useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { History } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { StandardDialog } from "@/components/common/standard-dialog";
import { StatusBadge } from "@/components/common/status-badge";
import { Button } from "@/components/ui/button";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { approvalStatusOf } from "@/components/communications/templates/builder/issue-copy";
import { TEMPLATES_PATH, type TemplateVersionView } from "@/components/communications/templates/builder/types";

// UI audit TB-27: every version of this template (GET /communications/templates/:id/versions, newest
// first) with its status and date, and a link to open it. A submitted, approved, rejected or used
// version can't change; opening one and saving makes it the newest draft.

export function VersionHistoryButton({ version }: { version: TemplateVersionView }) {
  const [open, setOpen] = useState(false);
  const [versions, setVersions] = useState<TemplateVersionView[] | null>(null);
  const [failed, setFailed] = useState(false);

  const load = async () => {
    setVersions(null);
    setFailed(false);
    try {
      setVersions(await apiFetch<TemplateVersionView[]>(`/communications/templates/${encodeURIComponent(version.id)}/versions`));
    } catch {
      setFailed(true);
    }
  };

  const latest = versions?.[0];
  const approved = versions?.find((item) => item.approvalStatus === "APPROVED");

  return (
    <>
      <Button type="button" size="sm" variant="ghost" onClick={() => { setOpen(true); void load(); }}>
        <History /> Versions
      </Button>
      <StandardDialog
        open={open}
        onClose={() => setOpen(false)}
        title={`Versions of ${version.name}`}
        subtitle="Newest first. Campaigns choose from approved versions and keep the version they were saved with."
        maxWidth="sm"
        actions={<Button variant="ghost" onClick={() => setOpen(false)}>Close</Button>}
      >
        {failed ? (
          <div role="alert" className="flex flex-wrap items-center gap-2 rounded-lg border p-3 text-sm">
            The versions couldn&apos;t be loaded. <Button variant="outline" size="sm" onClick={() => void load()}>Try again</Button>
          </div>
        ) : versions === null ? (
          <p role="status" className="text-sm text-muted-foreground">Loading versions…</p>
        ) : (
          <ol className="space-y-2" aria-label="Versions">
            {versions.map((item) => {
              const status = approvalStatusOf(item.approvalStatus);
              const current = item.id === version.id;
              return (
                <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3">
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold">Version {item.version}</span>
                      <StatusBadge tone={status.tone} label={status.label} />
                      {item.id === latest?.id ? <StatusBadge tone="info" label="Newest" /> : null}
                      {item.id === approved?.id ? <StatusBadge tone="accent" label="Newest approved" /> : null}
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {[item.createdAt ? `Created ${formatWorkspaceDateTime(item.createdAt)}` : null, item.approvedAt ? `approved ${formatWorkspaceDateTime(item.approvedAt)}` : null, item.subject ? `Subject: ${item.subject}` : null].filter(Boolean).join(" · ")}
                    </p>
                  </div>
                  {current ? (
                    <span className="text-xs text-muted-foreground">Open now</span>
                  ) : (
                    <Button asChild size="sm" variant="outline">
                      <HoverLink href={`${TEMPLATES_PATH}/${encodeURIComponent(item.id)}`} onClick={() => setOpen(false)}>Open</HoverLink>
                    </Button>
                  )}
                </li>
              );
            })}
          </ol>
        )}
      </StandardDialog>
    </>
  );
}
