"use client";

import { useMemo, useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { Archive, ArchiveRestore, Copy, LayoutTemplate, MoreHorizontal, Pencil, PenLine } from "lucide-react";
import { EmptyState } from "@/components/common/empty-state";
import { ListToolbar, type QuickFilter } from "@/components/common/list-toolbar";
import { StatusBadge } from "@/components/common/status-badge";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatWorkspaceDate } from "@/lib/date-format";
import { approvalStatusOf, blockerSummary } from "@/components/communications/templates/builder/issue-copy";
import { EDITOR_LABELS, PURPOSE_LABELS, TEMPLATES_PATH, type TemplatePurposeKind, type TemplateVersionView } from "@/components/communications/templates/builder/types";

// Communications P3 WP-3C: the email template list (Communications › Templates).
// UI audit TL-01/TL-02/TB-04: search, a purpose filter, an Updated column, row actions (open, duplicate,
// archive or restore) and statuses in words.

/** Plain-text templates keep their editor in Settings › Integrations › "Email, SMS & WhatsApp". */
export const PLAIN_TEMPLATES_PATH = "/dashboard/settings/messaging/email?section=own-server";

type PurposeFilter = "all" | TemplatePurposeKind;

const PURPOSE_FILTERS: QuickFilter<PurposeFilter>[] = [
  { value: "all", label: "All" },
  { value: "MARKETING", label: PURPOSE_LABELS.MARKETING },
  { value: "BUSINESS_COMMUNICATION", label: PURPOSE_LABELS.BUSINESS_COMMUNICATION },
  { value: "TRANSACTIONAL", label: PURPOSE_LABELS.TRANSACTIONAL },
];

/** The rows shown for a search, purpose and archived choice. Pure, for tests. */
export function filterTemplates(templates: readonly TemplateVersionView[], { search, purpose, showArchived }: { search: string; purpose: PurposeFilter; showArchived: boolean }) {
  const term = search.trim().toLowerCase();
  return templates.filter((template) => {
    if (!showArchived && template.isActive === false) return false;
    if (purpose !== "all" && template.purpose !== purpose) return false;
    if (!term) return true;
    return `${template.name} ${template.subject ?? ""} ${template.description ?? ""}`.toLowerCase().includes(term);
  });
}

export type TemplateRowActions = {
  onDuplicate?: (template: TemplateVersionView) => void;
  onRename?: (template: TemplateVersionView) => void;
  onArchive?: (template: TemplateVersionView, archived: boolean) => void;
};

export function TemplateList({ templates, actions = {}, busyId = null }: { templates: TemplateVersionView[]; actions?: TemplateRowActions; busyId?: string | null }) {
  const [search, setSearch] = useState("");
  const [purpose, setPurpose] = useState<PurposeFilter>("all");
  const [showArchived, setShowArchived] = useState(false);
  const archivedCount = templates.filter((template) => template.isActive === false).length;
  const rows = useMemo(() => filterTemplates(templates, { search, purpose, showArchived }), [templates, search, purpose, showArchived]);

  const rowMenu = (template: TemplateVersionView) => {
    const plain = template.editorType === "plain";
    const href = `${TEMPLATES_PATH}/${encodeURIComponent(template.id)}`;
    return (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button type="button" size="icon-xs" variant="ghost" aria-label={`Actions for ${template.name}`} disabled={busyId === template.id}><MoreHorizontal /></Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem asChild>
            <HoverLink href={plain ? PLAIN_TEMPLATES_PATH : href}><Pencil /> {plain ? "Edit in Settings" : "Open"}</HoverLink>
          </DropdownMenuItem>
          {!plain && actions.onRename ? <DropdownMenuItem onSelect={() => actions.onRename?.(template)}><PenLine /> Rename…</DropdownMenuItem> : null}
          {!plain && actions.onDuplicate ? <DropdownMenuItem onSelect={() => actions.onDuplicate?.(template)}><Copy /> Duplicate…</DropdownMenuItem> : null}
          {actions.onArchive ? (
            <>
              <DropdownMenuSeparator />
              {template.isActive === false ? (
                <DropdownMenuItem onSelect={() => actions.onArchive?.(template, false)}><ArchiveRestore /> Restore</DropdownMenuItem>
              ) : (
                <DropdownMenuItem variant="destructive" onSelect={() => actions.onArchive?.(template, true)}><Archive /> Archive…</DropdownMenuItem>
              )}
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    );
  };

  if (!templates.length) return <EmptyState variant="inline" icon={<LayoutTemplate />} title="No email templates yet" description="Start from scratch or copy a starter template." />;
  return (
    <div className="space-y-3">
      <ListToolbar
        search={{ value: search, onChange: setSearch, placeholder: "Search templates…", label: "Search templates" }}
        quickFilters={PURPOSE_FILTERS}
        quickFilter={purpose}
        onQuickFilterChange={setPurpose}
        actions={archivedCount ? (
          <Button type="button" size="sm" variant="ghost" aria-pressed={showArchived} onClick={() => setShowArchived((value) => !value)}>
            {showArchived ? "Hide archived" : `Show archived (${archivedCount})`}
          </Button>
        ) : null}
      />
      {rows.length ? (
        <>
        <ul aria-label="Email templates" className="divide-y rounded-xl border md:hidden">
          {rows.map((template) => {
            const plain = template.editorType === "plain";
            const status = approvalStatusOf(template.approvalStatus);
            return (
              <li key={template.id} className="flex min-w-0 items-start gap-2 p-3">
                <div className="min-w-0 flex-1 space-y-1">
                  <HoverLink className="block truncate text-sm font-medium text-primary hover:underline" href={plain ? PLAIN_TEMPLATES_PATH : `${TEMPLATES_PATH}/${encodeURIComponent(template.id)}`}>{template.name}</HoverLink>
                  {template.subject ? <span className="block truncate text-xs text-muted-foreground">{template.subject}</span> : null}
                  <span className="flex flex-wrap items-center gap-1">
                    <StatusBadge tone={status.tone} label={status.label} />
                    {template.isActive === false ? <StatusBadge tone="neutral" label="Archived" /> : null}
                    <span className="text-xs text-muted-foreground">{[template.purpose ? PURPOSE_LABELS[template.purpose] : null, template.updatedAt ? formatWorkspaceDate(template.updatedAt) : null].filter(Boolean).join(" · ")}</span>
                  </span>
                </div>
                {rowMenu(template)}
              </li>
            );
          })}
        </ul>
        <div className="hidden md:block">
        <Table exportName="Email templates" aria-label="Email templates">
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Editor</TableHead>
              <TableHead>Purpose</TableHead>
              <TableHead>Version</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Updated</TableHead>
              <TableHead><span className="sr-only">Actions</span></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((template) => {
              const plain = template.editorType === "plain";
              const status = approvalStatusOf(template.approvalStatus);
              const blockers = blockerSummary(template.sendBlockers.filter((code) => code !== "TEMPLATE_ARCHIVED"), template.approvalStatus);
              const href = `${TEMPLATES_PATH}/${encodeURIComponent(template.id)}`;
              return (
                <TableRow key={template.id} data-template-row={template.id}>
                  <TableCell className="min-w-40">
                    {plain ? (
                      <span className="block">
                        <span>{template.name}</span>
                        <HoverLink className="block text-xs text-primary hover:underline" href={PLAIN_TEMPLATES_PATH}>Plain text · edit in Settings</HoverLink>
                      </span>
                    ) : (
                      <HoverLink className="font-medium text-primary hover:underline" href={href}>{template.name}</HoverLink>
                    )}
                    {template.subject ? <span className="block max-w-72 truncate text-xs text-muted-foreground">{template.subject}</span> : null}
                  </TableCell>
                  <TableCell>{EDITOR_LABELS[template.editorType] ?? template.editorType}</TableCell>
                  <TableCell>{template.purpose ? PURPOSE_LABELS[template.purpose] : "Not set"}</TableCell>
                  <TableCell>{template.version}</TableCell>
                  <TableCell>
                    <span className="flex flex-wrap items-center gap-1">
                      <StatusBadge tone={status.tone} label={status.label} />
                      {template.isActive === false ? <StatusBadge tone="neutral" label="Archived" /> : null}
                    </span>
                    {blockers ? <span className="mt-0.5 block text-xs text-muted-foreground">{blockers}</span> : null}
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-sm text-muted-foreground">{template.updatedAt ? formatWorkspaceDate(template.updatedAt) : "—"}</TableCell>
                  <TableCell className="text-right">
                    {rowMenu(template)}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
        </div>
        </>
      ) : (
        <EmptyState variant="inline" icon={<LayoutTemplate />} title="No templates match" description="Try another search or purpose." />
      )}
    </div>
  );
}
