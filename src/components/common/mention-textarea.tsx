"use client";

import { forwardRef, useId, useImperativeHandle, useRef, useState } from "react";
import * as PopoverPrimitive from "@radix-ui/react-popover";
import { apiFetch } from "@/lib/api";
import { insertMention, matchingPeople, mentionedIds, mentionQuery, type MentionPerson } from "@/lib/mentions";
import { fetchCached } from "@/lib/views-metadata-cache";
import { Popover, PopoverContent } from "@/components/ui/popover";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

type User = { id: string; name?: string | null; status?: string | null };
const loadPeople = async (): Promise<MentionPerson[]> => {
    const users = await fetchCached("users", () => apiFetch<User[]>("/users"));
    return (Array.isArray(users) ? users : []).filter((user) => user.name?.trim() && (user.status ?? "ACTIVE") === "ACTIVE").map((user) => ({ id: user.id, name: user.name!.trim() }));
};

/** The ids to send with a note, worked out from its text (so a kept draft works too). */
export async function mentionsIn(text: string): Promise<string[]> {
    if (!text.includes("@")) return [];
    return mentionedIds(text, await loadPeople().catch(() => []));
}

/** What to add to "Note added" when someone mentioned couldn't be told. */
export function mentionNotice(result: { notTold?: string[] } | null | undefined, record: string): string | undefined {
    const names = result?.notTold ?? [];
    return names.length ? `${names.join(", ")} can't open this ${record}, so they weren't told.` : undefined;
}

// A text box where typing "@" offers the workspace's people. The list is a menu of its own, so Escape
// closes the list and not the dialog around it.
export const MentionTextarea = forwardRef<HTMLTextAreaElement, Omit<React.ComponentProps<typeof Textarea>, "value" | "onChange"> & { value: string; onValueChange: (value: string) => void }>(
    function MentionTextarea({ value, onValueChange, onKeyDown, ...props }, ref) {
        const box = useRef<HTMLTextAreaElement>(null);
        useImperativeHandle(ref, () => box.current!);
        const listId = useId();
        const [people, setPeople] = useState<MentionPerson[]>([]);
        const [typed, setTyped] = useState<{ start: number; query: string } | null>(null);
        const [active, setActive] = useState(0);
        const options = typed ? matchingPeople(people, typed.query) : [];
        const open = options.length > 0;

        const look = () => {
            const element = box.current;
            const next = element && element.selectionStart === element.selectionEnd ? mentionQuery(element.value, element.selectionStart) : null;
            if (next && !people.length) void loadPeople().then(setPeople, () => undefined);
            if (next?.start !== typed?.start || next?.query !== typed?.query) { setTyped(next); setActive(0); }
        };
        const pick = (person: MentionPerson) => {
            if (!typed || !box.current) return;
            const next = insertMention(value, typed.start, box.current.selectionStart, person);
            onValueChange(next.text);
            setTyped(null);
            requestAnimationFrame(() => { box.current?.focus(); box.current?.setSelectionRange(next.caret, next.caret); });
        };

        return (
            <Popover open={open} onOpenChange={(next) => { if (!next) setTyped(null); }}>
                <PopoverPrimitive.Anchor asChild>
                    <Textarea
                        {...props}
                        ref={box}
                        value={value}
                        aria-autocomplete="list"
                        aria-controls={open ? listId : undefined}
                        aria-activedescendant={open ? `${listId}-${active}` : undefined}
                        onChange={(event) => { onValueChange(event.target.value); look(); }}
                        onSelect={look}
                        onKeyDown={(event) => {
                            if (open && !event.metaKey && !event.ctrlKey) {
                                if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                                    event.preventDefault();
                                    setActive((current) => (current + (event.key === "ArrowDown" ? 1 : options.length - 1)) % options.length);
                                    return;
                                }
                                if (event.key === "Enter" || event.key === "Tab") { event.preventDefault(); pick(options[active] ?? options[0]); return; }
                            }
                            onKeyDown?.(event);
                        }}
                    />
                </PopoverPrimitive.Anchor>
                <PopoverContent
                    align="start"
                    className="w-64 p-1"
                    onOpenAutoFocus={(event) => event.preventDefault()}
                    onCloseAutoFocus={(event) => event.preventDefault()}
                    onInteractOutside={(event) => { if (event.target === box.current) event.preventDefault(); }}
                >
                    <ul id={listId} role="listbox" aria-label="People to mention">
                        {options.map((person, index) => (
                            <li
                                key={person.id}
                                id={`${listId}-${index}`}
                                role="option"
                                aria-selected={index === active}
                                // Before the text box loses focus.
                                onMouseDown={(event) => { event.preventDefault(); pick(person); }}
                                onMouseEnter={() => setActive(index)}
                                className={cn("cursor-pointer truncate rounded-md px-2 py-1.5 text-sm", index === active && "bg-accent text-accent-foreground")}
                            >
                                {person.name}
                            </li>
                        ))}
                    </ul>
                </PopoverContent>
            </Popover>
        );
    },
);
