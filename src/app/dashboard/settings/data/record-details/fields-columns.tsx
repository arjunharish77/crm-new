"use client";

import { useState } from "react";
import { closestCenter, DndContext, type DragEndEvent, KeyboardSensor, PointerSensor, useSensor, useSensors } from "@dnd-kit/core";
import { arrayMove, SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { GripVertical, Plus, Search, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { Input } from "@/components/ui/input";
import { useCustomFieldDefinitions } from "@/components/records/record-details";
import { customFieldKey, customKeyOf, MAX_DETAIL_FIELDS, RECORD_DETAIL_FIELDS, standardDetailField, type RecordDetailsObject } from "@/lib/record-details";

type Choice = { entry: string; label: string; note: string | null };

// The Record details page's own picker (settings standard, 24 Dec 2026): the fields shown on the left, in
// order (drag, or keyboard: space, arrows, space), and the rest on the right, so nothing is added from the
// end of a long page. Same fields and rules as components/admin/record-fields-picker.tsx, which the
// Disposition form's settings still use.
const LIST = "max-h-[calc(100dvh-17rem)] min-h-40 overflow-y-auto";

export function RecordFieldsColumns({ objectType, value, onChange, label }: {
    objectType: RecordDetailsObject;
    value: string[];
    onChange: (next: string[]) => void;
    label: string;
}) {
    const customFields = useCustomFieldDefinitions(objectType);
    const sensors = useSensors(useSensor(PointerSensor), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
    const [search, setSearch] = useState("");

    const choices: Choice[] = [
        ...RECORD_DETAIL_FIELDS[objectType].map((field) => ({ entry: field.key, label: field.label, note: null })),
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
    const wanted = search.trim().toLowerCase();
    const found = wanted ? notShown.filter((choice) => choice.label.toLowerCase().includes(wanted)) : notShown;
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
        <div className="grid min-w-0 md:grid-cols-2 md:divide-x max-md:divide-y">
            <section aria-label={`${label}: shown`} className="min-w-0">
                <div className="flex h-10 items-center justify-between gap-2 border-b px-3">
                    <h2 className="text-sm font-semibold">Shown, in this order</h2>
                    <span className="text-xs tabular-nums text-muted-foreground">{value.length} of {MAX_DETAIL_FIELDS}</span>
                </div>
                {shown.length === 0 ? (
                    <p className="px-3 py-3 text-sm text-muted-foreground">Nothing is shown. Add fields from the other list.</p>
                ) : (
                    <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
                        <SortableContext items={value} strategy={verticalListSortingStrategy}>
                            <ul className={`divide-y ${LIST}`}>
                                {shown.map((choice) => (
                                    <ShownRow key={choice.entry} choice={choice} onRemove={() => onChange(value.filter((entry) => entry !== choice.entry))} />
                                ))}
                            </ul>
                        </SortableContext>
                    </DndContext>
                )}
            </section>
            <section aria-label={`${label}: not shown`} className="min-w-0">
                <div className="flex h-10 items-center justify-between gap-2 border-b px-3">
                    <h2 className="text-sm font-semibold">Not shown</h2>
                    <div className="relative">
                        <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden />
                        <Input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Find a field" aria-label="Find a field that isn't shown" className="h-7 w-44 pl-7 max-md:h-9" />
                    </div>
                </div>
                {notShown.length === 0 ? (
                    <p className="px-3 py-3 text-sm text-muted-foreground">Every field is shown.</p>
                ) : found.length === 0 ? (
                    <p className="px-3 py-3 text-sm text-muted-foreground">No field matches “{search.trim()}”.</p>
                ) : (
                    <ul className={`divide-y ${LIST}`}>
                        {found.map((choice) => (
                            <li key={choice.entry} className="flex h-8 min-w-0 items-center gap-2 pl-3 pr-1.5">
                                <span className="min-w-0 flex-1 truncate text-sm">{choice.label}</span>
                                {choice.note ? <Badge tone="neutral">{choice.note}</Badge> : null}
                                <Button size="xs" variant="ghost" className="h-6" disabled={full} onClick={() => onChange([...value, choice.entry])} aria-label={`Show ${choice.label}`}>
                                    <Plus className="size-3.5" />Show
                                </Button>
                            </li>
                        ))}
                    </ul>
                )}
                {full ? <p className="border-t px-3 py-1.5 text-xs text-muted-foreground">At most {MAX_DETAIL_FIELDS} fields can be shown. Hide one to add another.</p> : null}
            </section>
        </div>
    );
}

function ShownRow({ choice, onRemove }: { choice: Choice; onRemove: () => void }) {
    const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: choice.entry });
    return (
        <li ref={setNodeRef} style={{ transform: CSS.Transform.toString(transform), transition }} className={isDragging ? "relative z-10 bg-card shadow-menu" : "bg-card"}>
            <div className="flex h-8 min-w-0 items-center gap-1.5 pl-1.5 pr-1">
                <button type="button" className="cursor-grab rounded-sm p-0.5 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" aria-label={`Move ${choice.label}`} {...attributes} {...listeners}>
                    <GripVertical className="size-4" aria-hidden />
                </button>
                <span className="min-w-0 flex-1 truncate text-sm">{choice.label}</span>
                {choice.note ? <Badge tone="neutral">{choice.note}</Badge> : null}
                <IconButton label={`Hide ${choice.label}`} size="icon-xs" onClick={onRemove} className="size-6 text-muted-foreground hover:text-destructive"><X className="size-3.5" /></IconButton>
            </div>
        </li>
    );
}
