"use client";

import Link from "next/link";
import { LayoutTemplate } from "lucide-react";
import { EmptyState } from "@/components/common/empty-state";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EDITOR_LABELS, PURPOSE_LABELS, TEMPLATES_PATH, type TemplateVersionView } from "@/components/communications/templates/builder/types";

// Communications P3 WP-3C: the email template list (Settings › Messaging & AI › Email templates).

export function TemplateList({ templates }: { templates: TemplateVersionView[] }) {
  if (!templates.length) return <EmptyState variant="inline" icon={<LayoutTemplate />} title="No email templates yet" description="Start from scratch or copy a starter template." />;
  return (
    <Table aria-label="Email templates">
      <TableHeader>
        <TableRow>
          <TableHead>Name</TableHead>
          <TableHead>Editor</TableHead>
          <TableHead>Purpose</TableHead>
          <TableHead>Version</TableHead>
          <TableHead>Status</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {templates.map((template) => (
          <TableRow key={template.id} data-template-row={template.id}>
            <TableCell>
              {template.editorType === "plain" ? (
                <span>{template.name}</span>
              ) : (
                <Link className="font-medium text-primary hover:underline" href={`${TEMPLATES_PATH}/${encodeURIComponent(template.id)}`}>{template.name}</Link>
              )}
            </TableCell>
            <TableCell>{EDITOR_LABELS[template.editorType] ?? template.editorType}</TableCell>
            <TableCell>{template.purpose ? PURPOSE_LABELS[template.purpose] : "Not set"}</TableCell>
            <TableCell>{template.version}</TableCell>
            <TableCell>
              {template.approvalStatus.toLowerCase().replace(/_/g, " ")}
              {template.sendBlockers.length ? <span className="block text-xs text-muted-foreground">{template.sendBlockers.join(", ").toLowerCase().replace(/_/g, " ")}</span> : null}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

