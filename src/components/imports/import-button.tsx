"use client";

import Link from "next/link";
import { FileUp } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/providers/auth-provider";
import { canImport } from "./can-import";
import type { WizardModule } from "./import-mapping";

// Piece 4: the list pages' "Import" button. Shown only to the people the import API lets in
// (canImport); opens the full-page wizard for the list's module.
export function ImportButton({ module }: { module: WizardModule }) {
    const { user } = useAuth();
    if (!canImport(user)) return null;
    return (
        <Button variant="outline" asChild>
            <Link href={`/dashboard/imports/new?module=${module}`}>
                <FileUp className="size-4" />
                Import
            </Link>
        </Button>
    );
}
