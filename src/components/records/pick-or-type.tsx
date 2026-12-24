"use client";

import { useState } from "react";
import { Check, ChevronsUpDown, Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Command, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { cn } from "@/lib/utils";

/** The options that match what was typed, and whether to offer the typed text itself as a new value. */
export function pickOrTypeChoices(options: readonly string[], typed: string): { matches: string[]; newValue: string | null } {
    const text = typed.trim();
    const needle = text.toLowerCase();
    return {
        matches: needle ? options.filter((option) => option.toLowerCase().includes(needle)) : [...options],
        newValue: text && !options.some((option) => option.trim().toLowerCase() === needle) ? text : null,
    };
}

// A pick list that also takes a value that isn't in it yet: the values already used come first, and
// what is typed can be used as it is (a lead's Source: "Website", or a new campaign's name).
export function PickOrType({ id, value, onChange, options, placeholder = "Choose or type", ariaLabel, invalid, size = "default", className }: {
    id?: string;
    value: string;
    onChange: (value: string) => void;
    options: readonly string[];
    placeholder?: string;
    ariaLabel?: string;
    invalid?: boolean;
    size?: "default" | "sm";
    className?: string;
}) {
    const [open, setOpen] = useState(false);
    const [typed, setTyped] = useState("");
    const { matches, newValue } = pickOrTypeChoices(options, typed);
    const choose = (next: string) => { onChange(next); setOpen(false); setTyped(""); };
    return (
        <Popover open={open} onOpenChange={(next) => { setOpen(next); if (!next) setTyped(""); }}>
            <div className={cn("relative w-full min-w-0", className)}>
                <PopoverTrigger asChild>
                    <Button id={id} type="button" variant="outline" size={size} role="combobox" aria-label={ariaLabel} aria-expanded={open} aria-invalid={invalid || undefined}
                        className={cn("w-full min-w-0 justify-between gap-2 font-normal", value && "pr-14")}>
                        <span className={cn("truncate", !value && "text-muted-foreground")}>{value || placeholder}</span>
                        <ChevronsUpDown className="size-4 shrink-0 opacity-60" aria-hidden />
                    </Button>
                </PopoverTrigger>
                {value ? (
                    <button type="button" aria-label="Clear" onClick={() => onChange("")} className="absolute right-8 top-1/2 -translate-y-1/2 rounded-sm p-0.5 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                        <X className="size-3.5" />
                    </button>
                ) : null}
            </div>
            <PopoverContent className="w-72 max-w-[calc(100dvw-2rem)] p-0" align="start">
                <Command shouldFilter={false}>
                    <CommandInput placeholder="Search or type a new one…" value={typed} onValueChange={setTyped} />
                    <CommandList>
                        {!matches.length && !newValue ? <p className="px-3 py-4 text-sm text-muted-foreground">Type a value to use it.</p> : null}
                        <CommandGroup>
                            {matches.map((option) => (
                                <CommandItem key={option} value={option} onSelect={() => choose(option)}>
                                    <Check className={cn("size-4", option === value ? "opacity-100" : "opacity-0")} aria-hidden />
                                    <span className="min-w-0 truncate">{option}</span>
                                </CommandItem>
                            ))}
                            {newValue ? <CommandItem key="__new__" value={`__new__${newValue}`} onSelect={() => choose(newValue)}><Plus className="size-4" aria-hidden /><span className="min-w-0 truncate">Use “{newValue}”</span></CommandItem> : null}
                        </CommandGroup>
                    </CommandList>
                </Command>
            </PopoverContent>
        </Popover>
    );
}
