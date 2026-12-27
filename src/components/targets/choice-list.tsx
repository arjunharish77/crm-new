"use client";

import * as React from "react";
import { Check, ChevronsUpDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";

export type ChoiceOption = { id: string; label: string };

/** Several choices from a list that can be searched: statuses, stages, outcomes. */
export function ChoiceList({ options, value, onChange, label, placeholder, invalid, className }: { options: ChoiceOption[]; value: string[]; onChange: (value: string[]) => void; label: string; placeholder: string; invalid?: boolean; className?: string }) {
    const names = value.map((id) => options.find((option) => option.id === id)?.label ?? "Deleted");
    const shown = names.length > 2 ? `${names.slice(0, 2).join(", ")} and ${names.length - 2} more` : names.join(", ");
    return (
        <Popover modal>
            <PopoverTrigger asChild>
                <Button type="button" variant="outline" role="combobox" aria-label={`${label}: ${shown || placeholder}`} aria-invalid={invalid || undefined} title={names.length > 2 ? names.join(", ") : undefined} className={cn("w-full min-w-0 justify-between font-normal", !names.length && "text-muted-foreground", className)}>
                    <span className="truncate">{shown || placeholder}</span>
                    <ChevronsUpDown className="size-4 shrink-0 opacity-50" />
                </Button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-[min(22rem,calc(100dvw-2rem))] p-0">
                <Command>
                    {options.length > 8 ? <CommandInput placeholder="Search" /> : null}
                    <CommandList className="max-h-64">
                        <CommandEmpty>Nothing found</CommandEmpty>
                        <CommandGroup>
                            {options.map((option) => {
                                const on = value.includes(option.id);
                                return (
                                    <CommandItem key={option.id} value={`${option.label} ${option.id}`} aria-checked={on} onSelect={() => onChange(on ? value.filter((id) => id !== option.id) : [...value, option.id])}>
                                        <Check className={cn("size-4", on ? "opacity-100" : "opacity-0")} />
                                        <span className="min-w-0 truncate">{option.label}</span>
                                        {on ? <span className="sr-only">Chosen</span> : null}
                                    </CommandItem>
                                );
                            })}
                        </CommandGroup>
                    </CommandList>
                </Command>
            </PopoverContent>
        </Popover>
    );
}
