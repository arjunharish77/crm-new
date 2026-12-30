"use client";

import { useId, useState } from "react";
import { PORTAL_ICON_NAMES } from "@/components/portal-site/icon-names";
import { PortalIcon } from "@/components/portal-site/icons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { Labelled } from "./controls";

export function IconControl({ label, value, onChange, optional, disabled }: { label: string; value: string | undefined; onChange: (value: string | undefined) => void; optional: boolean; disabled?: boolean }) {
    const id = useId(), [open, setOpen] = useState(false), [find, setFind] = useState("");
    const words = find.trim().toLowerCase().replace(/\s+/g, "-"), found = PORTAL_ICON_NAMES.filter((name) => name.includes(words));
    const choose = (next: string | undefined) => { onChange(next); setOpen(false); setFind(""); };
    return (
        <Labelled id={id} label={label}>
            <Popover open={open} onOpenChange={setOpen}>
                <PopoverTrigger asChild>
                    <Button id={id} type="button" variant="outline" disabled={disabled} className="w-full justify-start gap-2 px-2 font-normal">
                        {value ? <><PortalIcon name={value} size={16} /><span className="truncate text-xs">{value.replace(/-/g, " ")}</span></> : <span className="text-xs text-muted-foreground">No icon</span>}
                    </Button>
                </PopoverTrigger>
                <PopoverContent align="start" className="w-72 space-y-2 p-3">
                    <Input value={find} autoFocus onChange={(event) => setFind(event.target.value)} placeholder="Find an icon" aria-label="Find an icon" />
                    <div className="grid max-h-56 grid-cols-7 gap-1 overflow-y-auto">
                        {found.map((name) => (
                            <button key={name} type="button" title={name.replace(/-/g, " ")} aria-label={name.replace(/-/g, " ")} aria-pressed={value === name} onClick={() => choose(name)} className={cn("flex size-8 items-center justify-center rounded-md hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", value === name && "bg-selected text-primary")}><PortalIcon name={name} size={18} /></button>
                        ))}
                    </div>
                    {!found.length ? <p className="text-xs text-muted-foreground">No icon has that name.</p> : null}
                    {optional && value ? <Button type="button" size="xs" variant="ghost" onClick={() => choose(undefined)}>Take the icon away</Button> : null}
                </PopoverContent>
            </Popover>
        </Labelled>
    );
}
