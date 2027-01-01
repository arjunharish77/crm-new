"use client";

import { useState } from "react";
import { Check, ChevronsUpDown, Plus } from "lucide-react";
import { useLeadSources } from "@/components/leads/use-lead-sources";
import { PickOrType, pickOrTypeChoices } from "@/components/records/pick-or-type";
import { Button } from "@/components/ui/button";
import { Command, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { sameSource } from "@/lib/source-match";
import { cn } from "@/lib/utils";

/** The sources to choose from, with what a saved rule or view already names and the list doesn't have. */
export function sourceChoices(sources: readonly string[], held: readonly string[]): string[] {
    const all = [...sources];
    for (const value of held) if (value.trim() && !all.some((source) => sameSource(source, value))) all.push(value);
    return all;
}

/** `held` with `source` added, or taken out in every spelling. */
export const toggleSource = (held: readonly string[], source: string) =>
    held.some((value) => sameSource(value, source)) ? held.filter((value) => !sameSource(value, source)) : [...held, source];

// One or more sources in a condition: the workspace's own list, what the condition already holds, and a typed new one.
export function SourceValues({ value, onChange, ariaLabel, size = "default", className }: {
    value: unknown;
    onChange: (values: string[]) => void;
    ariaLabel?: string;
    size?: "default" | "sm";
    className?: string;
}) {
    const sources = useLeadSources(), [open, setOpen] = useState(false), [typed, setTyped] = useState("");
    const held = Array.isArray(value) ? value.map(String) : value ? [String(value)] : [];
    const choices = sourceChoices(sources, held), { matches, newValue } = pickOrTypeChoices(choices, typed);
    const shown = held.length === 1 ? choices.find((source) => sameSource(source, held[0])) ?? held[0] : held.length ? `${held.length} selected` : "";
    const toggle = (source: string) => { onChange(toggleSource(held, source)); setTyped(""); };
    return (
        <Popover open={open} onOpenChange={(next) => { setOpen(next); if (!next) setTyped(""); }}>
            <PopoverTrigger asChild>
                <Button type="button" variant="outline" size={size} role="combobox" aria-label={ariaLabel} aria-expanded={open} className={cn("w-full min-w-0 justify-between gap-2 font-normal", className)}>
                    <span className={cn("truncate", !shown && "text-muted-foreground")}>{shown || "Choose sources"}</span>
                    <ChevronsUpDown className="size-4 shrink-0 opacity-60" aria-hidden />
                </Button>
            </PopoverTrigger>
            <PopoverContent className="w-72 max-w-[calc(100dvw-2rem)] p-0" align="start">
                <Command shouldFilter={false}>
                    <CommandInput placeholder="Search or type a new one…" value={typed} onValueChange={setTyped} maxLength={120} />
                    <CommandList>
                        {!matches.length && !newValue ? <p className="px-3 py-4 text-sm text-muted-foreground">Type a source to use it.</p> : null}
                        <CommandGroup>
                            {matches.map((source) => {
                                const on = held.some((one) => sameSource(one, source));
                                return <CommandItem key={source} value={source} onSelect={() => toggle(source)}><Check className={cn("size-4", on ? "opacity-100" : "opacity-0")} aria-hidden /><span className="min-w-0 truncate">{source}</span>{on ? <span className="sr-only">Chosen</span> : null}</CommandItem>;
                            })}
                            {newValue ? <CommandItem key="__new__" value={`__new__${newValue}`} onSelect={() => toggle(newValue)}><Plus className="size-4" aria-hidden /><span className="min-w-0 truncate">Use “{newValue}”</span></CommandItem> : null}
                        </CommandGroup>
                    </CommandList>
                </Command>
            </PopoverContent>
        </Popover>
    );
}

/** One source: the workspace's list, or a typed new one. */
export function SourceValue(props: Omit<Parameters<typeof PickOrType>[0], "options">) {
    const sources = useLeadSources();
    return <PickOrType {...props} options={sourceChoices(sources, [props.value])} />;
}
