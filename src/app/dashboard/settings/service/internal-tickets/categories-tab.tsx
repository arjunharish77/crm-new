"use client";

import { useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { useRouter } from "next/navigation";
import { closestCenter, DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { arrayMove, SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { GripVertical, Plus, TicketCheck } from "lucide-react";
import { toast } from "sonner";
import { useConfirm } from "@/components/common/dialogs-provider";
import { EmptyState } from "@/components/common/empty-state";
import { StatusBadge } from "@/components/common/status-badge";
import { RowActionsMenu } from "@/components/communications/shared/row-actions-menu";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { apiFetch } from "@/lib/api";
import { SHARE_METHOD_LABELS, VISIBILITY_LABELS } from "@/lib/internal-tickets/category";
import type { SettingsCategory } from "@/lib/internal-tickets/types";
import type { TicketSettings } from "@/lib/server/internal-tickets/categories";
import { cn } from "@/lib/utils";
import { storedInput } from "./category-draft";

const BASE = "/dashboard/settings/service/internal-tickets";
type RowProps = { category: SettingsCategory; onEdit: () => void; onSetActive: (isActive: boolean) => void; onDelete: () => void };

function CategoryRow({ category, onEdit, onSetActive, onDelete }: RowProps) {
    const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: category.id });
    const names = category.targets.map((target) => target.name);
    return (
        <TableRow ref={setNodeRef} style={{ transform: CSS.Transform.toString(transform), transition }} className={cn("bg-card", isDragging && "relative z-10 shadow-menu")}>
            <TableCell className="w-8 pr-0">
                <button type="button" aria-label={`Drag ${category.name}`} className="flex cursor-grab items-center rounded-sm p-0.5 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring" {...attributes} {...listeners}>
                    <GripVertical className="size-4" />
                </button>
            </TableCell>
            <TableCell className="w-full min-w-44 max-w-0">
                <div className="flex min-w-0 items-center gap-2 overflow-hidden">
                    <HoverLink href={`${BASE}/${category.id}`} title={category.name} className="min-w-0 truncate rounded-sm font-medium outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring sm:shrink-0">{category.name}</HoverLink>
                    {category.description ? <span className="min-w-0 truncate text-muted-foreground max-sm:hidden" title={category.description}>{category.description}</span> : null}
                </div>
            </TableCell>
            <TableCell className="max-w-48 truncate 2xl:max-w-64" title={names.join(", ")}>
                {names.length ? <>{names.slice(0, 2).join(", ")}{names.length > 2 ? ` and ${names.length - 2} more` : ""}</> : <span className="text-status-warning-foreground">Nobody yet</span>}
            </TableCell>
            <TableCell>{SHARE_METHOD_LABELS[category.config.sharing.method].label}</TableCell>
            <TableCell>{VISIBILITY_LABELS[category.visibility].label}</TableCell>
            <TableCell className="text-right">{category.openTickets.toLocaleString()}</TableCell>
            <TableCell><StatusBadge tone={category.isActive ? "success" : "neutral"} label={category.isActive ? "On" : "Off"} /></TableCell>
            <TableCell className="text-right">
                <RowActionsMenu
                    label={`Actions for ${category.name}`}
                    actions={[
                        { key: "edit", label: "Edit", onSelect: onEdit },
                        { key: "active", label: category.isActive ? "Switch off" : "Switch on", onSelect: () => onSetActive(!category.isActive) },
                        { key: "delete", label: "Delete", destructive: true, onSelect: onDelete },
                    ]}
                />
            </TableCell>
        </TableRow>
    );
}

export function CategoriesTab({ settings, onChange, onReload }: { settings: TicketSettings; onChange: (categories: SettingsCategory[]) => void; onReload: () => void }) {
    const router = useRouter();
    const confirm = useConfirm();
    const [ordering, setOrdering] = useState(false);
    const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
    const { categories } = settings;

    const reorder = async ({ active, over }: DragEndEvent) => {
        if (!over || active.id === over.id || ordering) return;
        const at = (id: unknown) => categories.findIndex((category) => category.id === id);
        const next = arrayMove(categories, at(active.id), at(over.id));
        onChange(next);
        setOrdering(true);
        try {
            await apiFetch("/internal-tickets/settings/categories", { method: "PUT", body: JSON.stringify({ ids: next.map((category) => category.id) }) });
        } catch {
            toast.error("The new order couldn't be saved");
            onReload();
        } finally {
            setOrdering(false);
        }
    };

    const saveActive = async (category: SettingsCategory, isActive: boolean) => {
        try {
            const saved = await apiFetch<SettingsCategory>(`/internal-tickets/settings/categories/${category.id}`, { method: "PUT", body: JSON.stringify(storedInput(category, settings, { isActive })) });
            onChange(categories.map((entry) => (entry.id === saved.id ? saved : entry)));
            toast.success(isActive ? `${category.name} is on` : `${category.name} is off`);
        } catch (error: any) {
            toast.error(`${category.name} couldn't be switched ${isActive ? "on" : "off"}`, { description: error?.message, action: { label: "Open it", onClick: () => router.push(`${BASE}/${category.id}`) } });
        }
    };
    const setActive = async (category: SettingsCategory, isActive: boolean) => {
        const open = !category.openTickets ? "" : category.openTickets === 1 ? " Its open ticket stays as it is." : ` Its ${category.openTickets.toLocaleString()} open tickets stay as they are.`;
        if (!isActive && !(await confirm({ title: `Switch off “${category.name}”?`, description: `Nobody can raise a new ticket in it until you switch it on again.${open}`, confirmLabel: "Switch off" }))) return;
        await saveActive(category, isActive);
    };

    const explainInUse = async (category: SettingsCategory, reason: string) => {
        const title = `“${category.name}” can't be deleted`;
        if (!category.isActive) toast.error(title, { description: "It has tickets, and they need it. It's already off, so nobody can raise a new one in it." });
        else if (await confirm({ title, description: reason, confirmLabel: "Switch off" })) await saveActive(category, false);
    };
    const remove = async (category: SettingsCategory) => {
        if (category.tickets) return explainInUse(category, `It has ${category.tickets === 1 ? "1 ticket" : `${category.tickets.toLocaleString()} tickets`}. Switch it off instead: ${category.tickets === 1 ? "the ticket stays" : "the tickets stay"}, and nobody can raise a new one in it.`);
        if (!(await confirm({ title: `Delete “${category.name}”?`, description: "Its questions and rules go with it. This can't be undone.", confirmLabel: "Delete category", destructive: true }))) return;
        try {
            await apiFetch(`/internal-tickets/settings/categories/${category.id}`, { method: "DELETE" });
            onChange(categories.filter((entry) => entry.id !== category.id));
            toast.success("Category deleted");
        } catch (error: any) {
            // Somebody raised a ticket in it after this page loaded.
            if (error?.status === 409) await explainInUse(category, error.message);
            else toast.error(error?.message || "The category couldn't be deleted");
        }
    };

    if (!categories.length) return <EmptyState icon={<TicketCheck />} title="No categories yet" description="Staff can raise a ticket once there is a category to raise it in." action={<Button asChild><HoverLink href={`${BASE}/new`}><Plus className="size-4" />Add category</HoverLink></Button>} />;
    return (
        <Card className="gap-0 overflow-hidden py-0">
            <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={reorder}>
                <Table>
                    <TableHeader>
                        <TableRow>
                            <TableHead className="w-8 pr-0"><span className="sr-only">Order</span></TableHead>
                            <TableHead>Category</TableHead>
                            <TableHead>Who works on it</TableHead>
                            <TableHead>How they are shared</TableHead>
                            <TableHead>Who can see it</TableHead>
                            <TableHead className="text-right">Open tickets</TableHead>
                            <TableHead>State</TableHead>
                            <TableHead><span className="sr-only">Actions</span></TableHead>
                        </TableRow>
                    </TableHeader>
                    <SortableContext items={categories.map((category) => category.id)} strategy={verticalListSortingStrategy}>
                        <TableBody autoPage={false}>
                            {categories.map((category) => (
                                <CategoryRow key={category.id} category={category} onEdit={() => router.push(`${BASE}/${category.id}`)} onSetActive={(isActive) => setActive(category, isActive)} onDelete={() => remove(category)} />
                            ))}
                        </TableBody>
                    </SortableContext>
                </Table>
            </DndContext>
        </Card>
    );
}
