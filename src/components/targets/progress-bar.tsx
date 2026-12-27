import { cn } from "@/lib/utils";

/** How much of the number is reached. The words beside it say the same, so it is never colour alone. */
export function TargetBar({ share, label, className }: { share: number | null; label: string; className?: string }) {
    const shown = Math.min(100, Math.max(0, share ?? 0));
    return (
        <div role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={shown} aria-valuetext={`${share ?? 0}%`} className={cn("h-1.5 w-full overflow-hidden rounded-full bg-muted", className)}>
            <div className="h-full rounded-full bg-primary" style={{ width: `${shown}%` }} />
        </div>
    );
}
