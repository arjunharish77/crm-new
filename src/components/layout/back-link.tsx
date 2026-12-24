import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { cn } from "@/lib/utils";

// The one Back pattern (UI review 23 Dec 2026, N6): an arrow and the name of the page it goes to,
// above the title. PageHeader shows it through `backHref` and `backLabel`.
export function BackLink({ href, label = "Back", className }: { href: string; label?: string; className?: string }) {
    return (
        <Link href={href} className={cn("mb-1 inline-flex min-h-6 items-center gap-1 rounded-sm text-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", className)}>
            <ArrowLeft className="size-4" aria-hidden />
            {label}
        </Link>
    );
}
