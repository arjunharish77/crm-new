"use client";

import { useEffect, useState, useCallback } from "react";
import { apiFetch } from "@/lib/api";
import { toast } from "sonner";
import {
    Plus,
    Pencil,
    Trash2,
    GripVertical,
    List,
    Workflow,
} from "lucide-react";
import { ActivityTypeDialog } from "./activity-type-dialog";
import { CustomFieldManager } from '@/components/admin/custom-field-manager';
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EmptyState } from "@/components/common/empty-state";
import { StatusBadge } from "@/components/common/status-badge";
import { PageHeader } from "@/components/layout/page-header";
import { cn } from "@/lib/utils";
import {
    DndContext,
    closestCenter,
    KeyboardSensor,
    PointerSensor,
    useSensor,
    useSensors,
    DragEndEvent,
} from "@dnd-kit/core";
import {
    arrayMove,
    SortableContext,
    sortableKeyboardCoordinates,
    verticalListSortingStrategy,
    useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { motion } from "framer-motion";
import { fadeInUp } from "@/lib/motion";
import { useConfirmDelete } from "@/components/common/used-by-note";

interface ActivityType {
    id: string;
    name: string;
    icon?: string;
    color?: string;
    order: number;
    isActive: boolean;
    isSystem?: boolean;
}

function SortableActivityTypeRow({ activityType, onEdit, onDelete, onManageFields }: {
    activityType: ActivityType;
    onEdit: () => void;
    onDelete: () => void;
    onManageFields: () => void;
}) {
    const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
        id: activityType.id,
    });

    const style = {
        transform: CSS.Transform.toString(transform),
        transition,
        zIndex: isDragging ? 2 : undefined,
        position: isDragging ? ('relative' as const) : undefined,
    };

    const color = activityType.color || "#6b7280";

    return (
        <TableRow ref={setNodeRef} style={style} className={cn("bg-card", isDragging && "shadow-menu")}>
            <TableCell className="w-8 pr-0">
                <button
                    type="button"
                    {...attributes}
                    {...listeners}
                    className="flex cursor-grab items-center rounded-sm p-0.5 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    aria-label={`Drag ${activityType.name}`}
                >
                    <GripVertical className="size-4" />
                </button>
            </TableCell>
            <TableCell className="w-full">
                <div className="flex min-w-0 items-center gap-2">
                    <span className="flex size-6 shrink-0 items-center justify-center rounded-md border" style={{ backgroundColor: `${color}1a`, color, borderColor: `${color}33` }} aria-hidden>
                        <Workflow className="size-3.5" />
                    </span>
                    <span className="font-medium">{activityType.name}</span>
                </div>
            </TableCell>
            <TableCell className="text-muted-foreground">{activityType.isSystem ? "By the CRM only" : "By hand"}</TableCell>
            <TableCell><StatusBadge tone={activityType.isActive ? "success" : "neutral"} label={activityType.isActive ? "Active" : "Inactive"} /></TableCell>
            <TableCell>
                <div className="flex items-center justify-end gap-1">
                    <Button variant="outline" size="xs" onClick={onManageFields} aria-label={`Fields of ${activityType.name}`}>
                        <List className="size-3.5" />
                        Fields
                    </Button>
                    <IconButton label={`Edit ${activityType.name}`} onClick={onEdit}><Pencil className="size-4" /></IconButton>
                    {activityType.isSystem ? (
                        // Same size as the delete button, so every row's buttons line up.
                        <Button aria-label="Remove" variant="ghost" size="icon-sm" className="invisible" aria-hidden="true" tabIndex={-1} disabled>
                            <Trash2 className="size-4" />
                        </Button>
                    ) : (
                        <IconButton label={`Delete ${activityType.name}`} onClick={onDelete} className="text-muted-foreground hover:text-destructive"><Trash2 className="size-4" /></IconButton>
                    )}
                </div>
            </TableCell>
        </TableRow>
    );
}

export default function ActivityTypesPage() {
    const confirmDelete = useConfirmDelete();
    const [activityTypes, setActivityTypes] = useState<ActivityType[]>([]);
    const [loading, setLoading] = useState(true);
    const [editingType, setEditingType] = useState<ActivityType | null>(null);
    const [managingType, setManagingType] = useState<ActivityType | null>(null);
    const [dialogOpen, setDialogOpen] = useState(false);

    const sensors = useSensors(
        useSensor(PointerSensor),
        useSensor(KeyboardSensor, {
            coordinateGetter: sortableKeyboardCoordinates,
        })
    );

    const fetchActivityTypes = useCallback(async () => {
        setLoading(true);
        try {
            const data = await apiFetch("/activity-types");
            setActivityTypes(data.sort((a: ActivityType, b: ActivityType) => a.order - b.order));
        } catch (error) {
            toast.error("Failed to fetch activity types");
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        fetchActivityTypes();
    }, [fetchActivityTypes]);

    const handleDragEnd = async (event: DragEndEvent) => {
        const { active, over } = event;

        if (over && active.id !== over.id) {
            const oldIndex = activityTypes.findIndex((item) => item.id === active.id);
            const newIndex = activityTypes.findIndex((item) => item.id === over.id);
            const reordered = arrayMove(activityTypes, oldIndex, newIndex);
            const updated = reordered.map((item, index) => ({ ...item, order: index + 1 }));

            setActivityTypes(updated);

            try {
                // Batch update order
                await Promise.all(updated.map(type =>
                    apiFetch(`/activity-types/${type.id}`, {
                        method: "PATCH",
                        body: JSON.stringify({ order: type.order }),
                    })
                ));
                toast.success("Order updated");
            } catch (error) {
                toast.error("Failed to update order");
                fetchActivityTypes();
            }
        }
    };

    const handleDelete = async ({ id, name }: ActivityType) => {
        if (!(await confirmDelete("activityType", id, { title: `Delete ${name}?`, confirmLabel: "Delete type", destructive: true }))) {
            return;
        }

        try {
            await apiFetch(`/activity-types/${id}`, { method: "DELETE" });
            toast.success("Activity type deleted");
            fetchActivityTypes();
        } catch (error: any) {
            toast.error(error.message || "Failed to delete activity type");
        }
    };

    const handleEdit = (type: ActivityType) => {
        setEditingType(type);
        setDialogOpen(true);
    };

    const handleCreate = () => {
        setEditingType(null);
        setDialogOpen(true);
    };

    const handleManageFields = (type: ActivityType) => {
        setManagingType(type);
    };

    return (
        <motion.div
            variants={fadeInUp}
            initial="initial"
            animate="animate"
            className="min-w-0"
        >
            <PageHeader
                title="Activity types"
                description="The kinds of activity people log. Drag a row to change the order on activity forms."
                primaryAction={<Button onClick={handleCreate}><Plus className="size-4" />Add activity type</Button>}
            />

            {loading ? (
                <Skeleton className="h-48 w-full" />
            ) : activityTypes.length === 0 ? (
                <EmptyState title="No activity types yet" action={<Button onClick={handleCreate}><Plus className="size-4" />Add activity type</Button>} />
            ) : (
                <Card className="gap-0 overflow-hidden py-0">
                    <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
                        <Table>
                            <TableHeader>
                                <TableRow>
                                    <TableHead className="w-8 pr-0"><span className="sr-only">Order</span></TableHead>
                                    <TableHead>Type</TableHead>
                                    <TableHead>Logged</TableHead>
                                    <TableHead>State</TableHead>
                                    <TableHead><span className="sr-only">Actions</span></TableHead>
                                </TableRow>
                            </TableHeader>
                            <SortableContext items={activityTypes.map((t) => t.id)} strategy={verticalListSortingStrategy}>
                                <TableBody autoPage={false}>
                                    {activityTypes.map((type) => (
                                        <SortableActivityTypeRow
                                            key={type.id}
                                            activityType={type}
                                            onEdit={() => handleEdit(type)}
                                            onDelete={() => handleDelete(type)}
                                            onManageFields={() => handleManageFields(type)}
                                        />
                                    ))}
                                </TableBody>
                            </SortableContext>
                        </Table>
                    </DndContext>
                </Card>
            )}

            <ActivityTypeDialog
                open={dialogOpen}
                onOpenChange={setDialogOpen}
                activityType={editingType}
                onSuccess={() => {
                    setDialogOpen(false);
                    fetchActivityTypes();
                }}
            />

            {managingType && (
                <CustomFieldManager
                    open={!!managingType}
                    onOpenChange={(open) => !open && setManagingType(null)}
                    entityType="ACTIVITY_TYPE"
                    relatedTypeId={managingType.id}
                    relatedTypeName={managingType.name}
                />
            )}
        </motion.div>
    );
}
