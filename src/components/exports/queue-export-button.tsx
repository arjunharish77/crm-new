"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { CheckCircle2, Download, Files, ListChecks } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { useRecordAccess } from "@/hooks/use-record-access";
import { exportFileTypes, exportScopeFor, exportSummary, FILE_TYPE_LABELS, type ExportFileType, type ExportScope, type PickedExportScope } from "@/components/exports/export-summary";
import { EXPORT_ROW_LIMIT } from "@/lib/export-labels";
import { tableNeedsLeadExport } from "@/lib/table-export-keys";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

type ExportTemplate = {
  id: string;
  name: string;
  moduleName: string;
  filters: Record<string, unknown>;
  columns: string[];
};

type QueueExportButtonProps = {
  moduleName: "LEADS" | "OPPORTUNITIES" | "ACTIVITIES" | "TASKS" | "PARTNERS" | "PAYOUTS" | "REPORTS" | "FORMS" | "AUDIT_LOGS" | "USERS";
  filters?: Record<string, unknown>;
  columns?: string[];
  selectedIds?: string[];
  currentPageIds?: string[];
  totalItems?: number;
  label?: string;
  /** One line saying what goes into the file, for a list with no rows to choose between. Worked out from the module when left out. */
  summary?: string;
  size?: React.ComponentProps<typeof Button>["size"];
  variant?: React.ComponentProps<typeof Button>["variant"];
  disabled?: boolean;
};

const SCOPE_LABELS: Record<ExportScope, string> = {
  SELECTED: "Selected rows",
  CURRENT_PAGE: "Current page",
  FULL_VIEW: "All matching this view",
};

const SCOPE_BEING_PREPARED: Record<ExportScope, string> = {
  SELECTED: "The selected rows are being prepared.",
  CURRENT_PAGE: "The rows on this page are being prepared.",
  FULL_VIEW: "Your file is being prepared. You'll find it under Exports.",
};

const SCOPE_DESCRIPTIONS: Record<ExportScope, string> = {
  SELECTED: "Only the rows you ticked.",
  CURRENT_PAGE: "Only the rows currently visible here.",
  FULL_VIEW: "Every record matching the current filters.",
};

const NO_TEMPLATE = "__none";

function cleanIds(ids?: string[]) {
  return Array.from(new Set((ids ?? []).map((id) => String(id)).filter(Boolean)));
}

// One way to export everywhere (UI review K8): the button always opens the same small box. The box
// holds what applies to the list (which rows, the file type when there is more than one, saved
// templates) and one button that starts the export. A list with nothing to choose still opens it,
// with one line saying what goes into the file, so nothing starts by surprise.
export function QueueExportButton({
  moduleName,
  filters = {},
  columns = [],
  selectedIds,
  currentPageIds,
  totalItems,
  label = "Export",
  summary,
  size,
  variant = "outline",
  disabled = false,
}: QueueExportButtonProps) {
  const router = useRouter();
  const { can } = useRecordAccess();
  const fieldId = React.useId();
  const [loading, setLoading] = React.useState(false);
  const [open, setOpen] = React.useState(false);
  // XLSX is for reports and the lists that travel with them, PDF for inbuilt reports only -- see
  // fetchExportContent in exports.ts. Every other module keeps its existing CSV-only export.
  const fileTypes = exportFileTypes(moduleName, filters);
  const supportsAlternateFormat = fileTypes.length > 1;
  const [chosenFormat, setExportFormat] = React.useState<ExportFileType>("CSV");
  const exportFormat = fileTypes.includes(chosenFormat) ? chosenFormat : "CSV";
  const selected = React.useMemo(() => cleanIds(selectedIds), [selectedIds]);
  const currentPage = React.useMemo(() => cleanIds(currentPageIds), [currentPageIds]);
  // Saved templates belong to the lists that offer a choice of rows, as before. A table's own file (table-exports.ts)
  // has fixed columns, and a template of another table would bring that table's rows.
  const offersTemplates = (selectedIds !== undefined || currentPageIds !== undefined) && filters.reportKind !== "TABLE";
  // The rows the box stands on follow the ticks (exportScopeFor), until the person chooses otherwise.
  const [pickedScope, setPickedScope] = React.useState<PickedExportScope>(null);
  const scope = exportScopeFor(pickedScope, selected.length, currentPage.length);
  const [templates, setTemplates] = React.useState<ExportTemplate[]>([]);
  const [selectedTemplateId, setSelectedTemplateId] = React.useState("");
  const [templateOverride, setTemplateOverride] = React.useState<{ filters: Record<string, unknown>; columns: string[] } | null>(null);
  const [saveAsTemplateName, setSaveAsTemplateName] = React.useState("");

  React.useEffect(() => {
    if (!open || !offersTemplates || templates.length > 0) return;
    apiFetch<ExportTemplate[]>("/exports/templates")
      .then((data) => setTemplates((data || []).filter((template) => template.moduleName === moduleName && (template.filters?.reportKind ?? null) === (filters.reportKind ?? null))))
      .catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const scopeCount = (candidate: ExportScope) => {
    if (candidate === "SELECTED") return selected.length;
    if (candidate === "CURRENT_PAGE") return currentPage.length;
    return totalItems ?? null;
  };

  const queueExport = async (exportScope: ExportScope) => {
    setLoading(true);
    try {
      const effectiveFilters = { ...filters, ...(templateOverride?.filters ?? {}) };
      const effectiveColumns = templateOverride?.columns?.length ? templateOverride.columns : columns;
      if (exportScope === "SELECTED") effectiveFilters.selectedIds = selected;
      if (exportScope === "CURRENT_PAGE") effectiveFilters.selectedIds = currentPage;

      if (saveAsTemplateName.trim()) {
        await apiFetch("/exports/templates", {
          method: "POST",
          body: JSON.stringify({ name: saveAsTemplateName.trim(), moduleName, filters, columns: effectiveColumns }),
        }).catch(() => toast.error("Export will proceed, but saving the template failed"));
      }

      const created = await apiFetch<{ status: string }>("/exports", {
        method: "POST",
        body: JSON.stringify({
          moduleName,
          filters: effectiveFilters,
          columns: effectiveColumns,
          exportType: supportsAlternateFormat ? exportFormat : undefined,
          metadata: {
            exportScope,
            requestedRecordCount: scopeCount(exportScope),
          },
        }),
      });
      setOpen(false);
      setSaveAsTemplateName("");
      setSelectedTemplateId("");
      setTemplateOverride(null);
      toast.success(created.status === "PENDING_APPROVAL" ? "Export waiting for approval, because it includes a sensitive field" : "Export started", {
        description: exportScope === "FULL_VIEW" && (totalItems ?? 0) > EXPORT_ROW_LIMIT ? `Only the first ${EXPORT_ROW_LIMIT.toLocaleString("en-IN")} rows fit in one file. Narrow the filters to get the rest.` : SCOPE_BEING_PREPARED[exportScope],
        action: {
          label: "Open",
          onClick: () => {
            router.push("/dashboard/exports");
          },
        },
      });
    } catch (error: any) {
      toast.error(error?.message || "The export couldn't be started");
    } finally {
      setLoading(false);
    }
  };

  const applyTemplate = (templateId: string) => {
    setSelectedTemplateId(templateId);
    const template = templates.find((item) => item.id === templateId);
    setTemplateOverride(template ? { filters: template.filters, columns: template.columns } : null);
  };

  // The server refuses these files too (lib/server/table-exports.ts).
  if (filters.reportKind === "TABLE" && tableNeedsLeadExport(filters.table) && !can("leads", "export")) return null;

  const scopeOptions = (["SELECTED", "CURRENT_PAGE", "FULL_VIEW"] as ExportScope[]).filter((option) => {
    if (option === "SELECTED") return selected.length > 0;
    if (option === "CURRENT_PAGE") return currentPage.length > 0;
    return true;
  });
  // With no rows checked and none on the page there is nothing to choose: everything that matches is exported.
  const choosesRows = scopeOptions.length > 1;
  const chosenScope: ExportScope = choosesRows && scopeOptions.includes(scope) ? scope : "FULL_VIEW";
  const overLimit = (totalItems ?? 0) > EXPORT_ROW_LIMIT;
  const limitNote = `A file holds ${EXPORT_ROW_LIMIT.toLocaleString("en-IN")} rows, so this one stops there. Narrow the filters to get the rest.`;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button type="button" variant={variant} size={size} disabled={disabled || loading}>
          <Download className="size-4" />
          {label}
        </Button>
      </PopoverTrigger>
      {/* The box lives outside the page; a press inside it must not count as a press on whatever holds the button. */}
      <PopoverContent align="end" data-slot="export-box" className="w-[340px] max-w-[calc(100vw-1.5rem)] p-3" onClick={(event) => event.stopPropagation()}>
        <div className="mb-3">
          <h3 className="text-sm font-semibold">{label}</h3>
          <p className="text-xs text-muted-foreground">{choosesRows ? "Choose which rows go into the file." : summary ?? exportSummary({ moduleName, filters, totalItems })}</p>
          {!choosesRows && overLimit ? <p className="mt-1 text-xs text-status-warning-foreground">{limitNote}</p> : null}
        </div>
        {templates.length > 0 && (
          <div className="mb-3 space-y-1.5">
            <Label htmlFor={`${fieldId}-template`} className="text-xs">Load saved template</Label>
            <Select value={selectedTemplateId || NO_TEMPLATE} onValueChange={(value) => applyTemplate(value === NO_TEMPLATE ? "" : value)}>
              <SelectTrigger id={`${fieldId}-template`} className="w-full">
                <SelectValue placeholder="None" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NO_TEMPLATE}>None</SelectItem>
                {templates.map((template) => (
                  <SelectItem key={template.id} value={template.id}>{template.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
        {choosesRows ? (
          <RadioGroup aria-label="Rows to export" value={chosenScope} onValueChange={(value) => setPickedScope({ scope: value as ExportScope, withSelection: selected.length > 0 })} className="gap-2">
            {scopeOptions.map((option) => {
              const count = scopeCount(option);
              const Icon = option === "SELECTED" ? ListChecks : option === "CURRENT_PAGE" ? Files : CheckCircle2;
              return (
                <Label
                  key={option}
                  className="flex cursor-pointer items-start gap-3 rounded-lg border p-3 transition-colors hover:bg-accent has-[[data-state=checked]]:border-primary has-[[data-state=checked]]:bg-primary/5"
                >
                  <RadioGroupItem value={option} className="mt-1" />
                  <Icon className="mt-0.5 size-4 text-primary" />
                  <span className="grid flex-1 gap-1">
                    <span className="flex items-center justify-between gap-3 text-sm font-bold">
                      {SCOPE_LABELS[option]}
                      {count !== null ? <span className="text-xs text-muted-foreground">{count.toLocaleString()}</span> : null}
                    </span>
                    <span className="text-xs font-normal text-muted-foreground">{SCOPE_DESCRIPTIONS[option]}</span>
                    {option === "FULL_VIEW" && overLimit ? <span className="text-xs font-normal text-status-warning-foreground">{limitNote}</span> : null}
                  </span>
                </Label>
              );
            })}
          </RadioGroup>
        ) : null}
        {supportsAlternateFormat ? (
          <div className={choosesRows ? "mt-3 space-y-1.5" : "space-y-1.5"}>
            <Label htmlFor={`${fieldId}-file-type`} className="text-xs">File type</Label>
            <Select value={exportFormat} onValueChange={(value) => setExportFormat(value as ExportFileType)}>
              <SelectTrigger id={`${fieldId}-file-type`} className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {fileTypes.map((type) => <SelectItem key={type} value={type}>{FILE_TYPE_LABELS[type]}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
        ) : null}
        {offersTemplates ? (
          <>
            <div className="mt-3 flex items-center gap-2">
              <Checkbox
                id={`${fieldId}-save`}
                checked={!!saveAsTemplateName}
                onCheckedChange={(checked) => setSaveAsTemplateName(checked ? "My export" : "")}
              />
              <Label htmlFor={`${fieldId}-save`} className="text-xs font-normal">Save as a reusable template</Label>
            </div>
            {saveAsTemplateName && (
              <Input
                className="mt-1.5"
                aria-label="Template name"
                value={saveAsTemplateName}
                onChange={(event) => setSaveAsTemplateName(event.target.value)}
                placeholder="Template name"
              />
            )}
          </>
        ) : null}
        <div className="mt-3 flex items-center justify-end gap-2">
          {/* Exports left the main navigation (UI/UX plan decision 27); past exports are here. */}
          <Link href="/dashboard/exports" className="mr-auto rounded-sm text-sm text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            Your exports
          </Link>
          <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <Button type="button" size="sm" isLoading={loading} onClick={() => queueExport(chosenScope)}>
            {loading ? null : <Download className="size-4" />}
            Start export
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function ExportHistoryLink() {
  return (
    <Button variant="ghost" asChild>
      <Link href="/dashboard/exports">Export Requests</Link>
    </Button>
  );
}
