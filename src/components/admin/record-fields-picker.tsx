"use client";

import { closestCenter, DndContext, type DragEndEvent, KeyboardSensor, PointerSensor, useSensor, useSensors } from "@dnd-kit/core";
import { arrayMove, SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { GripVertical, Plus, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { useCustomFieldDefinitions } from "@/components/records/record-details";
import { customFieldKey, customKeyOf, MAX_DETAIL_FIELDS, RECORD_DETAIL_FIELDS, standardDetailField, type RecordDetailsObject } from "@/lib/record-details";

type Choice = { entry: string; label: string; note: string | null };

// Picks and orders the fields of a Details box or of the Disposition form's read-only context
// (22 Dec 2026): the shown fields in order (drag, or keyboard: space then arrows), and the rest to add.
// Lists standard fields, calculated facts and the existing custom fields (Settings › Objects & fields).
export function RecordFieldsPicker({ objectType, value, onChange, allowPageOnly, label }: {
    objectType: RecordDetailsObject;
    value: string[];
    onChange: (next: string[]) => void;
    allowPageOnly: boolean;
    label: string;
}) {
    const customFields = useCustomFieldDefinitions(objectType);
    const sensors = useSensors(useSensor(PointerSensor), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));

    const choices: Choice[] = [
        ...RECORD_DETAIL_FIELDS[objectType].filter((field) => allowPageOnly || !field.pageOnly).map((field) => ({ entry: field.key, label: field.label, note: null })),
        ...customFields.filter((field) => field.isActive !== false).sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
            .map((field) => ({ entry: customFieldKey(field.key), label: field.label, note: field.entityTypeId ? "Custom · one opportunity type" : "Custom" })),
    ];
    const describe = (entry: string): Choice => {
        const found = choices.find((choice) => choice.entry === entry);
        if (found) return found;
        const custom = customKeyOf(entry);
        return { entry, label: custom ?? standardDetailField(objectType, entry)?.label ?? entry, note: custom ? "Custom field no longer available" : null };
    };
    const shown = value.map(describe);
    const notShown = choices.filter((choice) => !value.includes(choice.entry));
    const full = value.length >= MAX_DETAIL_FIELDS;

    const onDragEnd = (event: DragEndEvent) => {
        const { active, over } = event;
        if (!over || active.id === over.id) return;
        const from = value.indexOf(String(active.id));
        const to = value.indexOf(String(over.id));
        if (from < 0 || to < 0) return;
        onChange(arrayMove(value, from, to));
    };

    return (
        <div className="space-y-4">
            <section aria-label={`${label}: shown`}>
                <h3 className="mb-2 text-sm font-semibold">Shown, in this order</h3>
                {shown.length === 0 ? (
                    <p className="rounded-lg border border-dashed p-3 text-sm text-muted-foreground">Nothing is shown. Add fields below.</p>
                ) : (
                    <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
                        <SortableContext items={value} strategy={verticalListSortingStrategy}>
                            <ul className="divide-y rounded-lg border">
                                {shown.map((choice) => (
                                    <ShownRow key={choice.entry} choice={choice} onRemove={() => onChange(value.filter((entry) => entry !== choice.entry))} />
                                ))}
                            </ul>
                        </SortableContext>
                    </DndContext>
                )}
            </section>
            <section aria-label={`${label}: not shown`}>
                <h3 className="mb-2 text-sm font-semibold">Not shown</h3>
                {notShown.length === 0 ? (
                    <p className="text-sm text-muted-foreground">Every field is shown.</p>
                ) : (
                    <ul className="divide-y rounded-lg border">
                        {notShown.map((choice) => (
                            <li key={choice.entry} className="flex min-w-0 items-center gap-2 px-3 py-2">
                                <span className="min-w-0 flex-1 truncate text-sm">{choice.label}</span>
                                {choice.note ? <Badge tone="neutral">{choice.note}</Badge> : null}
                                <Button size="xs" variant="outline" disabled={full} onClick={() => onChange([...value, choice.entry])} aria-label={`Show ${choice.label}`}>
                                    <Plus className="size-3.5" />Show
                                </Button>
                            </li>
                        ))}
                    </ul>
                )}
                {full ? <p className="mt-2 text-xs text-muted-foreground">At most {MAX_DETAIL_FIELDS} fields can be shown.</p> : null}
            </section>
        </div>
    );
}

function ShownRow({ choice, onRemove }: { choice: Choice; onRemove: () => void }) {
    const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: choice.entry });
    return (
        <li ref={setNodeRef} style={{ transform: CSS.Transform.toString(transform), transition }} className={isDragging ? "relative z-10 bg-card shadow-menu" : "bg-card"}>
            <div className="flex min-w-0 items-center gap-2 px-2 py-2">
                <button type="button" className="cursor-grab rounded-sm p-1 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" aria-label={`Move ${choice.label}`} {...attributes} {...listeners}>
                    <GripVertical className="size-4" aria-hidden />
                </button>
                <span className="min-w-0 flex-1 truncate text-sm font-medium">{choice.label}</span>
                {choice.note ? <Badge tone="neutral">{choice.note}</Badge> : null}
                <IconButton label={`Hide ${choice.label}`} onClick={onRemove} className="text-muted-foreground hover:text-destructive"><X className="size-4" /></IconButton>
            </div>
        </li>
    );
}
