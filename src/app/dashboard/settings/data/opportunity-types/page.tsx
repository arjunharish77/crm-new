'use client';

import { useCallback, useEffect, useState } from 'react';
import {
    closestCenter,
    DndContext,
    DragEndEvent,
    KeyboardSensor,
    PointerSensor,
    useSensor,
    useSensors,
} from '@dnd-kit/core';
import {
    arrayMove,
    SortableContext,
    sortableKeyboardCoordinates,
    useSortable,
    verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { motion } from 'framer-motion';
import {
    GripVertical,
    Layout,
    List,
    ListOrdered,
    Plus,
    Settings,
} from 'lucide-react';
import { OpportunityTypeIcon } from './opportunity-type-icons';
import { toast } from 'sonner';
import { CustomFieldManager } from '@/components/admin/custom-field-manager';
import { StageEditor } from '@/components/opportunities/stage-editor';
import { PageHeader } from '@/components/layout/page-header';
import { useConfirm } from '@/components/common/dialogs-provider';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { EmptyState } from '@/components/common/empty-state';
import { StatusBadge } from '@/components/common/status-badge';
import { RowActionsMenu } from '@/components/communications/shared/row-actions-menu';
import { apiFetch } from '@/lib/api';
import { fadeInUp } from '@/lib/motion';
import { cn } from '@/lib/utils';
import type { OpportunityType as OpportunityTypeRecord } from '@/types/opportunity-types';
import { OpportunityTypeDialog } from './opportunity-type-dialog';

type OpportunityType = OpportunityTypeRecord & {
    // What the server says keeps it from being deleted; null when nothing does.
    deleteBlocked?: string | null;
};

function iconColorStyles(color?: string | null) {
    const value = color || '#3b82f6';
    return {
        color: value,
        backgroundColor: `${value}1a`,
        borderColor: `${value}33`,
    };
}

interface SortableTypeRowProps {
    type: OpportunityType;
    onManageFields: (type: OpportunityType) => void;
    onManageStages: (type: OpportunityType) => void;
    onEdit: (type: OpportunityType) => void;
    onSetActive: (type: OpportunityType, isActive: boolean) => void;
    onDelete: (type: OpportunityType) => void;
}

// One type per table row (settings standard, 24 Dec 2026); it was a large card with five buttons.
function SortableTypeRow({ type, onManageFields, onManageStages, onEdit, onSetActive, onDelete }: SortableTypeRowProps) {
    const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: type.id });
    const stages = (type as any).stages as unknown[] | undefined;

    return (
        <TableRow
            ref={setNodeRef}
            style={{ transform: CSS.Transform.toString(transform), transition }}
            className={cn('bg-card', isDragging && 'relative z-10 shadow-menu')}
        >
            <TableCell className="w-8 pr-0">
                <button
                    type="button"
                    className="flex cursor-grab items-center rounded-sm p-0.5 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                    aria-label={`Drag ${type.name}`}
                    {...attributes}
                    {...listeners}
                >
                    <GripVertical className="size-4" />
                </button>
            </TableCell>
            <TableCell className="w-full min-w-44 max-w-0">
                {/* The name never runs under the next column: on a narrow screen it is cut short and the table scrolls inside its box. */}
                <div className="flex min-w-0 items-center gap-2 overflow-hidden">
                    <span className="flex size-6 shrink-0 items-center justify-center rounded-md border [&_svg]:size-3.5" style={iconColorStyles(type.color)} aria-hidden>
                        <OpportunityTypeIcon name={type.icon} />
                    </span>
                    <span className="min-w-0 truncate font-medium sm:shrink-0" title={type.name}>{type.name}</span>
                    {type.description ? <span className="min-w-0 truncate text-muted-foreground" title={type.description}>{type.description}</span> : null}
                </div>
            </TableCell>
            <TableCell><StatusBadge tone={type.isActive ? 'success' : 'neutral'} label={type.isActive ? 'Active' : 'Inactive'} /></TableCell>
            <TableCell>{type.programId ? 'Yes' : <span className="text-muted-foreground">—</span>}</TableCell>
            <TableCell className="text-right">{stages ? stages.length.toLocaleString() : '—'}</TableCell>
            <TableCell className="text-right">{type._count ? type._count.customFields.toLocaleString() : '—'}</TableCell>
            <TableCell className="text-right">{type._count ? type._count.opportunities.toLocaleString() : '—'}</TableCell>
            <TableCell>
                <div className="flex items-center justify-end gap-1">
                    <Button variant="outline" size="xs" onClick={() => onManageStages(type)} aria-label={`Stages of ${type.name}`}>
                        <ListOrdered className="size-3.5" />
                        Stages
                    </Button>
                    <Button variant="outline" size="xs" onClick={() => onManageFields(type)} aria-label={`Fields of ${type.name}`}>
                        <List className="size-3.5" />
                        Fields
                    </Button>
                    <RowActionsMenu
                        label={`More actions for ${type.name}`}
                        actions={[
                            { key: 'edit', label: 'Edit', onSelect: () => onEdit(type) },
                            { key: 'active', label: type.isActive ? 'Deactivate' : 'Activate', onSelect: () => onSetActive(type, !type.isActive) },
                            { key: 'delete', label: 'Delete', destructive: true, onSelect: () => onDelete(type) },
                        ]}
                    />
                </div>
            </TableCell>
        </TableRow>
    );
}

export default function OpportunityTypesPage() {
    const [types, setTypes] = useState<OpportunityType[]>([]);
    const [loading, setLoading] = useState(true);
    const [dialogOpen, setDialogOpen] = useState(false);
    const [editingType, setEditingType] = useState<OpportunityType | null>(null);
    const [managingType, setManagingType] = useState<OpportunityType | null>(null);
    const [stagesType, setStagesType] = useState<OpportunityType | null>(null);
    const confirm = useConfirm();

    const sensors = useSensors(
        useSensor(PointerSensor),
        useSensor(KeyboardSensor, {
            coordinateGetter: sortableKeyboardCoordinates,
        })
    );

    const fetchTypes = useCallback(async () => {
        try {
            setLoading(true);
            const data = await apiFetch('/opportunity-types');
            setTypes(data.sort((a: OpportunityType, b: OpportunityType) => a.order - b.order));
        } catch (error) {
            toast.error("The opportunity types couldn't be loaded");
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        fetchTypes();
    }, [fetchTypes]);

    const handleCreate = () => {
        setEditingType(null);
        setDialogOpen(true);
    };

    const handleManageFields = (type: OpportunityType) => {
        setManagingType(type);
    };

    const handleEdit = (type: OpportunityType) => {
        setEditingType(type);
        setDialogOpen(true);
    };

    const handleDragEnd = async (event: DragEndEvent) => {
        const { active, over } = event;

        if (over && active.id !== over.id) {
            const oldIndex = types.findIndex((item) => item.id === active.id);
            const newIndex = types.findIndex((item) => item.id === over.id);
            const newOrder = arrayMove(types, oldIndex, newIndex);

            setTypes(newOrder);

            try {
                await apiFetch('/opportunity-types/reorder', {
                    method: 'PUT',
                    body: JSON.stringify({ ids: newOrder.map((type) => type.id) }),
                });
                toast.success('Order updated');
            } catch (error) {
                toast.error("The new order couldn't be saved");
                fetchTypes();
            }
        }
    };

    const saveActive = async (type: OpportunityType, isActive: boolean) => {
        try {
            await apiFetch(`/opportunity-types/${type.id}`, { method: 'PATCH', body: JSON.stringify({ isActive }) });
            toast.success(isActive ? `${type.name} is active` : `${type.name} is inactive`);
            fetchTypes();
        } catch {
            toast.error(isActive ? "The type couldn't be activated" : "The type couldn't be deactivated");
        }
    };

    const handleSetActive = async (type: OpportunityType, isActive: boolean) => {
        if (!isActive && !(await confirm({ title: `Deactivate “${type.name}”?`, description: 'Its opportunities stay as they are. Nothing new can be created in it until you activate it again.', confirmLabel: 'Deactivate' }))) return;
        await saveActive(type, isActive);
    };

    const explainInUse = async (type: OpportunityType, reason: string) => {
        const title = `“${type.name}” can't be deleted`;
        if (!type.isActive) toast.error(title, { description: `${reason.split(' Deactivate it instead')[0]} It's already inactive, so nothing new can be created in it.` });
        else if (await confirm({ title, description: reason, confirmLabel: 'Deactivate' })) await saveActive(type, false);
    };

    const handleDelete = async (type: OpportunityType) => {
        if (type.deleteBlocked) {
            await explainInUse(type, type.deleteBlocked);
            return;
        }
        if (!(await confirm({ title: `Delete “${type.name}”?`, description: "Its stages and its own fields go with it. This can't be undone.", confirmLabel: 'Delete type', destructive: true }))) {
            return;
        }

        try {
            await apiFetch(`/opportunity-types/${type.id}`, { method: 'DELETE' });
            toast.success('Opportunity type deleted');
            fetchTypes();
        } catch (error: any) {
            // Something started using it after this page loaded.
            if (error?.status === 409) await explainInUse(type, error.message);
            else toast.error("The type couldn't be deleted");
        }
    };

    return (
        <motion.div
            variants={fadeInUp}
            initial="initial"
            animate="animate"
            className="min-w-0"
        >
            <PageHeader title="Opportunity types & stages" description="Each type has its own stages and its own fields. Drag a row to change the order." primaryAction={<Button onClick={handleCreate}><Plus className="size-4" />Add type</Button>} />

            {loading ? (
                <Skeleton className="h-40 w-full" />
            ) : types.length === 0 ? (
                <EmptyState icon={<Settings />} title="No opportunity types yet" description="A type has its own stages and its own fields." action={<Button onClick={handleCreate}><Plus className="size-4" />Add type</Button>} />
            ) : (
                <Card className="gap-0 overflow-hidden py-0">
                    <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
                        <Table>
                            <TableHeader>
                                <TableRow>
                                    <TableHead className="w-8 pr-0"><span className="sr-only">Order</span></TableHead>
                                    <TableHead>Type</TableHead>
                                    <TableHead>State</TableHead>
                                    <TableHead>Linked to catalog</TableHead>
                                    <TableHead className="text-right">Stages</TableHead>
                                    <TableHead className="text-right">Own fields</TableHead>
                                    <TableHead className="text-right">Opportunities</TableHead>
                                    <TableHead><span className="sr-only">Actions</span></TableHead>
                                </TableRow>
                            </TableHeader>
                            <SortableContext items={types.map((type) => type.id)} strategy={verticalListSortingStrategy}>
                                <TableBody autoPage={false}>
                                    {types.map((type) => (
                                        <SortableTypeRow
                                            key={type.id}
                                            type={type}
                                            onManageFields={handleManageFields}
                                            onManageStages={setStagesType}
                                            onEdit={handleEdit}
                                            onSetActive={handleSetActive}
                                            onDelete={handleDelete}
                                        />
                                    ))}
                                </TableBody>
                            </SortableContext>
                        </Table>
                    </DndContext>
                </Card>
            )}

            <OpportunityTypeDialog
                open={dialogOpen}
                onOpenChange={setDialogOpen}
                opportunityType={editingType}
                onSuccess={() => {
                    setDialogOpen(false);
                    fetchTypes();
                }}
            />

            {stagesType && (
                <StageEditor
                    open={!!stagesType}
                    onOpenChange={(open) => !open && setStagesType(null)}
                    typeId={stagesType.id}
                    typeName={stagesType.name}
                    onChanged={fetchTypes}
                />
            )}

            {managingType && (
                <CustomFieldManager
                    open={!!managingType}
                    onOpenChange={(open) => !open && setManagingType(null)}
                    entityType="OPPORTUNITY_TYPE"
                    relatedTypeId={managingType.id}
                    relatedTypeName={managingType.name}
                />
            )}
        </motion.div>
    );
}
