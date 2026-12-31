"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { apiFetch } from "@/lib/api";
import { API, SOURCES_PAGE, type SourceShown } from "./shared";

/** On the import page: a file of an agency goes to that agency's source, with its matching and its field rules. Nothing without agencies. */
export function FromAnAgency() {
    const router = useRouter(), [agencies, setAgencies] = useState<Array<{ id: string; name: string }>>([]);
    useEffect(() => {
        let left = false;
        apiFetch<{ sources: SourceShown[] }>(API).then(({ sources }) => { if (!left) setAgencies(sources.filter((source) => source.kind === "AGENCY" && source.isActive).map(({ id, name }) => ({ id, name }))); }, () => undefined);
        return () => { left = true; };
    }, []);
    if (!agencies.length) return null;
    return (
        <DropdownMenu>
            <DropdownMenuTrigger asChild><Button variant="outline">From an agency<ChevronDown className="size-4" aria-hidden /></Button></DropdownMenuTrigger>
            <DropdownMenuContent align="end">
                {agencies.map((agency) => <DropdownMenuItem key={agency.id} onSelect={() => router.push(`${SOURCES_PAGE}/${agency.id}?section=files&upload=1`)}>{agency.name}</DropdownMenuItem>)}
            </DropdownMenuContent>
        </DropdownMenu>
    );
}
