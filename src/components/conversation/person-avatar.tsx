import { cn } from "@/lib/utils";

// The same person has the same colour everywhere. The colour says nothing by itself: the name is always beside it.
const TINTS = [
    "bg-status-info text-status-info-foreground",
    "bg-status-accent text-status-accent-foreground",
    "bg-status-success text-status-success-foreground",
    "bg-status-neutral text-status-neutral-foreground",
] as const;

/** "Demo Counsellor 2" → "DC". A one-word name gives its first letter. */
export function initials(name: string): string {
    const words = name.trim().split(/\s+/).filter((word) => /^\p{L}/u.test(word));
    const letters = words.length > 1 ? [words[0], words[words.length - 1]] : words;
    return letters.map((word) => Array.from(word)[0]).join("").toUpperCase() || "?";
}

export function avatarTint(name: string): string {
    let sum = 0;
    for (const letter of name) sum = (sum * 31 + (letter.codePointAt(0) ?? 0)) % 9973;
    return TINTS[sum % TINTS.length];
}

/** Somebody's initials in a circle. Decoration only: put the name next to it. */
export function PersonAvatar({ name, size = "md", className }: { name: string | null | undefined; size?: "sm" | "md"; className?: string }) {
    return (
        <span aria-hidden className={cn("inline-flex shrink-0 select-none items-center justify-center rounded-full font-semibold", size === "sm" ? "size-5 text-[10px]" : "size-7 text-xs", name ? avatarTint(name) : "border border-dashed text-muted-foreground", className)}>
            {name ? initials(name) : "?"}
        </span>
    );
}
