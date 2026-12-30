"use client";

import { ErrorState } from "@/components/common/error-state";

// Priority Module 12's "product catalog" item 4, "admin catalog management UI." One generic,
// reusable list+create/edit/delete component, parameterized by a field config, shared across
// all 10 named catalog entities (universities, campuses, programs, courses, intakes, fee plans,
// scholarship rules, eligibility rules, application stages, application checklists) rather than
// 10 near-duplicated bespoke components -- every entity's own fields differ, but the actual
// list/dialog/save/delete shape is identical.
import { useEffect, useState } from "react";
import { ChevronRight, Loader2, Pencil, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { useAbortableRequest } from "@/hooks/use-abortable-request";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { StandardDialog } from "@/components/common/standard-dialog";
import { EmptyState } from "@/components/common/empty-state";
import { cn } from "@/lib/utils";
import type { CatalogEntityKey } from "@/lib/repositories/catalog-postgres";
import { useConfirm } from "@/components/common/dialogs-provider";

export type CatalogFieldType = "text" | "textarea" | "number" | "boolean" | "date" | "select" | "choices";

export type CatalogFieldConfig = {
  key: string;
  label: string;
  type: CatalogFieldType;
  options?: { value: string; label: string }[];
  placeholder?: string;
  defaultValue?: string | number | boolean;
  /** Shown under the field; for "choices" also when there is nothing to choose from. */
  help?: string;
};

interface CatalogEntityManagerProps {
  entityKey: CatalogEntityKey;
  // The parent record's id (e.g. a University id, for a "campuses" manager) -- omit entirely
  // for "universities", whose parent (a per-tenant default catalog) is auto-managed server-side.
  parentId?: string | null;
  requiresParent?: boolean;
  fields: CatalogFieldConfig[];
  title: string;
  emptyDescription: string;
  // Optional drill-down affordance: clicking a row (not its Edit/Delete buttons) selects it as
  // the parent context for a nested manager below (e.g. selecting a University shows its own
  // Campuses/Programs; selecting a Program shows its own Courses/Intakes/etc).
  onSelectItem?: (item: any) => void;
  selectedId?: string | null;
  // A few facts shown in muted text after the name (city, level, dates); the description otherwise.
  summary?: (item: any) => string | null | undefined;
  // One line above the list, beside the Add button (what a click on a row opens).
  hint?: string;
}

/** "Universities" -> "university", "Campuses" -> "campus", "Fee plans" -> "fee plan". */
export function singular(label: string) {
  const text = label.toLowerCase();
  if (text.endsWith("ies")) return `${text.slice(0, -3)}y`;
  if (/(us|ss|x|ch|sh)es$/.test(text)) return text.slice(0, -2);
  return text.endsWith("s") ? text.slice(0, -1) : text;
}
const emptyOf = (field: CatalogFieldConfig) => (field.type === "boolean" ? false : field.type === "choices" ? [] : "");
const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

export function CatalogEntityManager({
  entityKey,
  parentId,
  requiresParent = true,
  fields,
  title,
  emptyDescription,
  onSelectItem,
  selectedId,
  summary,
  hint,
}: CatalogEntityManagerProps) {
  const confirmAction = useConfirm();
  const [items, setItems] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingItem, setEditingItem] = useState<any | null>(null);
  const [formData, setFormData] = useState<Record<string, unknown>>({});
  const [saving, setSaving] = useState(false);

  const canLoad = !requiresParent || !!parentId;

  const nextSignal = useAbortableRequest();
  const load = () => {
    const signal = nextSignal();
    if (!canLoad) {
      setItems([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError(null);
    const params = new URLSearchParams();
    if (parentId) params.set("parentId", parentId);
    const query = params.toString();
    apiFetch<any[]>(`/catalog/${entityKey}${query ? `?${query}` : ""}`, { signal })
      .then((data) => { if (!signal.aborted) setItems(Array.isArray(data) ? data : []); })
      .catch(() => { if (!signal.aborted) setLoadError(`Could not load ${title.toLowerCase()}.`); })
      .finally(() => { if (!signal.aborted) setLoading(false); });
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entityKey, parentId]);

  const defaultFormData = (): Record<string, unknown> => {
    const defaults: Record<string, unknown> = {};
    for (const field of fields) {
      defaults[field.key] = field.defaultValue ?? emptyOf(field);
    }
    return defaults;
  };

  const openCreate = () => {
    setEditingItem(null);
    setFormData(defaultFormData());
    setDialogOpen(true);
  };

  const openEdit = (item: any) => {
    setEditingItem(item);
    const values: Record<string, unknown> = {};
    for (const field of fields) {
      values[field.key] = item[field.key] ?? emptyOf(field);
    }
    setFormData(values);
    setDialogOpen(true);
  };

  const handleSubmit = async () => {
    if (!String(formData.name ?? "").trim()) {
      toast.error("Name is required");
      return;
    }
    setSaving(true);
    try {
      if (editingItem) {
        await apiFetch(`/catalog/${entityKey}/${editingItem.id}`, { method: "PATCH", body: JSON.stringify(formData) });
        toast.success(`${sentence(singular(title))} saved`);
      } else {
        await apiFetch(`/catalog/${entityKey}`, { method: "POST", body: JSON.stringify({ ...formData, parentId }) });
        toast.success(`${sentence(singular(title))} added`);
      }
      setDialogOpen(false);
      load();
    } catch (error: any) {
      toast.error(error.message || "Failed to save");
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (item: any) => {
    if (!(await confirmAction({ title: `Delete ${singular(title)}?`, description: `"${item.name}" will be deleted. This can't be undone.`, confirmLabel: "Delete", destructive: true }))) return;
    try {
      await apiFetch(`/catalog/${entityKey}/${item.id}`, { method: "DELETE" });
      toast.success(`${sentence(singular(title))} deleted`);
      load();
    } catch (error: any) {
      toast.error(error.message || "Failed to delete");
    }
  };

  if (!canLoad) {
    return <p className="text-sm text-muted-foreground">Choose a record first to see its {title.toLowerCase()}.</p>;
  }

  const addButton = (
    <Button size="sm" onClick={openCreate}>
      <Plus className="size-4" />
      Add {singular(title)}
    </Button>
  );

  return (
    <div className="min-w-0">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 text-sm text-muted-foreground">{hint ?? (loading || loadError ? "" : `${items.length.toLocaleString()} ${items.length === 1 ? singular(title) : title.toLowerCase()}`)}</p>
        {addButton}
      </div>

      {loading ? (
        <Skeleton className="h-24 w-full" aria-label="Loading" />
      ) : loadError ? <ErrorState description={loadError} onRetry={load} /> : items.length === 0 ? (
        <EmptyState variant="inline" title={`No ${title.toLowerCase()} yet`} description={emptyDescription} />
      ) : (
        // Plain rows (settings standard, 24 Dec 2026): one line each, no box around a row.
        <div className="divide-y rounded-lg border">
          {items.map((item) => {
            const selected = selectedId === item.id;
            const selectable = !!onSelectItem;
            const facts = summary?.(item) ?? item.description;
            return (
              <div
                key={item.id}
                role={selectable ? "button" : undefined}
                tabIndex={selectable ? 0 : undefined}
                aria-label={selectable ? `Open ${item.name}` : undefined}
                onClick={selectable ? () => onSelectItem!(item) : undefined}
                onKeyDown={selectable ? (event) => {
                  if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
                    event.preventDefault();
                    onSelectItem!(item);
                  }
                } : undefined}
                className={cn(
                  "flex min-h-8 min-w-0 items-center gap-2 py-0.5 pl-3 pr-1 first:rounded-t-lg last:rounded-b-lg",
                  selectable && "cursor-pointer transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  selected && "bg-selected",
                )}
              >
                <span className="min-w-0 shrink truncate text-sm font-medium">{item.name}</span>
                {facts ? <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">{facts}</span> : <span className="flex-1" />}
                {item.isActive === false ? <Badge tone="neutral">Inactive</Badge> : null}
                <div className="flex shrink-0 items-center">
                  <Button size="icon-xs" variant="ghost" onClick={(event) => { event.stopPropagation(); openEdit(item); }} aria-label={`Edit ${item.name}`}>
                    <Pencil className="size-3.5" />
                  </Button>
                  <Button size="icon-xs" variant="ghost" className="text-muted-foreground hover:text-destructive" onClick={(event) => { event.stopPropagation(); handleDelete(item); }} aria-label={`Delete ${item.name}`}>
                    <Trash2 className="size-3.5" />
                  </Button>
                  {selectable ? <ChevronRight className="mx-1 size-4 text-muted-foreground" aria-hidden /> : null}
                </div>
              </div>
            );
          })}
        </div>
      )}

      <StandardDialog
        open={dialogOpen}
        onClose={() => setDialogOpen(false)}
        title={editingItem ? `Edit ${singular(title)}` : `Add ${singular(title)}`}
        maxWidth="sm"
        actions={
          <>
            <Button variant="outline" onClick={() => setDialogOpen(false)} disabled={saving}>Cancel</Button>
            <Button onClick={handleSubmit} disabled={saving}>
              {saving ? <Loader2 className="size-4 animate-spin" /> : null}
              {saving ? "Saving…" : editingItem ? "Save changes" : `Add ${singular(title)}`}
            </Button>
          </>
        }
      >
        <div className="grid items-start gap-3 sm:grid-cols-2">
          {fields.map((field) => {
            if (field.type === "boolean") {
              return (
                <label key={field.key} className="flex items-center gap-2 text-sm sm:col-span-2">
                  <Checkbox
                    checked={!!formData[field.key]}
                    onCheckedChange={(checked) => setFormData({ ...formData, [field.key]: !!checked })}
                  />
                  {field.label}
                </label>
              );
            }
            if (field.type === "choices") {
              const chosen = Array.isArray(formData[field.key]) ? (formData[field.key] as string[]) : [];
              return (
                <fieldset key={field.key} className="min-w-0 space-y-1.5 sm:col-span-2">
                  <legend className="text-sm font-medium">{field.label}</legend>
                  {field.options?.length ? (
                    <div className="grid max-h-40 gap-x-4 gap-y-1.5 overflow-y-auto rounded-lg border p-2 sm:grid-cols-2">
                      {field.options.map((option) => (
                        <label key={option.value} className="flex min-w-0 items-center gap-2 text-sm">
                          <Checkbox checked={chosen.includes(option.value)} onCheckedChange={(checked) => setFormData({ ...formData, [field.key]: checked ? [...chosen, option.value] : chosen.filter((value) => value !== option.value) })} />
                          <span className="min-w-0 truncate" title={option.label}>{option.label}</span>
                        </label>
                      ))}
                    </div>
                  ) : null}
                  {field.help ? <p className="text-xs text-muted-foreground">{field.help}</p> : null}
                </fieldset>
              );
            }
            return (
              <div key={field.key} className={cn("space-y-1", (field.type === "textarea" || field.key === "name") && "sm:col-span-2")}>
                <Label htmlFor={`catalog-field-${field.key}`}>{field.label}</Label>
                {field.type === "textarea" ? (
                  <Textarea
                    id={`catalog-field-${field.key}`}
                    rows={2}
                    value={String(formData[field.key] ?? "")}
                    onChange={(event) => setFormData({ ...formData, [field.key]: event.target.value })}
                  />
                ) : field.type === "select" ? (
                  <Select
                    value={String(formData[field.key] ?? "")}
                    onValueChange={(value) => setFormData({ ...formData, [field.key]: value })}
                  >
                    <SelectTrigger id={`catalog-field-${field.key}`} className="w-full"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {(field.options ?? []).map((option) => (
                        <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                ) : (
                  <Input
                    id={`catalog-field-${field.key}`}
                    type={field.type === "number" ? "number" : field.type === "date" ? "date" : "text"}
                    value={String(formData[field.key] ?? "")}
                    placeholder={field.placeholder}
                    onChange={(event) => setFormData({ ...formData, [field.key]: event.target.value })}
                  />
                )}
              </div>
            );
          })}
        </div>
      </StandardDialog>
    </div>
  );
}
