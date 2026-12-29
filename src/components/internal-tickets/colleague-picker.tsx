"use client";

import { useEffect, useState } from "react";
import { Check, ChevronsUpDown, Loader2 } from "lucide-react";
import { ticketApi } from "@/components/internal-tickets/ticket-api";
import { Button } from "@/components/ui/button";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { TicketPerson } from "@/lib/internal-tickets/types";
import { cn } from "@/lib/utils";

// Someone who works here, searched by name on the server. RecordPicker reads the workspace's user list, with
// emails, which isn't needed to raise a ticket for a colleague.
export function ColleaguePicker({ id, value, onChange, placeholder = "Choose a colleague", clearLabel = "Nobody", ...aria }: {
    id?: string;
    value: TicketPerson | null;
    onChange: (person: TicketPerson | null) => void;
    placeholder?: string;
    clearLabel?: string;
    "aria-invalid"?: boolean;
    "aria-describedby"?: string;
}) {
    const [open, setOpen] = useState(false);
    const [term, setTerm] = useState("");
    const [people, setPeople] = useState<TicketPerson[]>([]);
    const [state, setState] = useState<"loading" | "ready" | "failed">("loading");

    useEffect(() => {
        if (!open) return;
        let active = true;
        setState("loading");
        const timer = window.setTimeout(() => {
            ticketApi.colleagues(term).then((found) => { if (active) { setPeople(found); setState("ready"); } }, () => { if (active) { setPeople([]); setState("failed"); } });
        }, term ? 250 : 0);
        return () => { active = false; window.clearTimeout(timer); };
    }, [open, term]);

    const choose = (person: TicketPerson | null) => { onChange(person); setOpen(false); setTerm(""); };
    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
                <Button id={id} type="button" variant="outline" role="combobox" aria-expanded={open} aria-invalid={aria["aria-invalid"]} aria-describedby={aria["aria-describedby"]} className="w-full justify-between border-input px-3 font-normal aria-invalid:border-destructive">
                    <span className={cn("truncate", !value && "text-subtle-foreground")}>{value?.name ?? placeholder}</span>
                    <ChevronsUpDown className="size-4 shrink-0 opacity-60" />
                </Button>
            </PopoverTrigger>
            <PopoverContent className="w-[var(--radix-popover-trigger-width)] min-w-64 p-0" align="start">
                <Command shouldFilter={false}>
                    <CommandInput value={term} onValueChange={setTerm} placeholder="Search by name…" />
                    <CommandList>
                        {state === "loading" && !people.length ? (
                            <div role="status" className="flex items-center gap-2 px-3 py-4 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" />Searching…</div>
                        ) : state === "failed" ? (
                            <div role="alert" className="px-3 py-4 text-sm text-destructive">The search didn&apos;t work. Try again.</div>
                        ) : <CommandEmpty>Nobody with this name.</CommandEmpty>}
                        {state !== "failed" ? (
                            <CommandGroup>
                                {value && !term ? <CommandItem value="__clear__" onSelect={() => choose(null)} className="text-muted-foreground">{clearLabel}</CommandItem> : null}
                                {people.map((person) => (
                                    <CommandItem key={person.id} value={person.id} onSelect={() => choose(person)}>
                                        <Check className={cn("size-4 shrink-0", person.id === value?.id ? "opacity-100" : "opacity-0")} />
                                        <span className="truncate">{person.name}</span>
                                    </CommandItem>
                                ))}
                            </CommandGroup>
                        ) : null}
                    </CommandList>
                </Command>
            </PopoverContent>
        </Popover>
    );
}
