import { Input } from "@/components/ui/input";
import { MAX_FILTER_DAYS } from "@/lib/query-filters";
import { cn } from "@/lib/utils";

/** The number in "in the last … days": digits only, kept as a number. */
export function DaysInput({ value, onChange, label = "Number of days", className }: { value: unknown; onChange: (value: number | "") => void; label?: string; className?: string }) {
    return (
        <div className={cn("flex items-center gap-2", className)}>
            <Input
                type="number"
                inputMode="numeric"
                min={1}
                max={MAX_FILTER_DAYS}
                step={1}
                aria-label={label}
                value={typeof value === "number" || typeof value === "string" ? value : ""}
                onChange={(event) => {
                    const days = Math.trunc(Number(event.target.value));
                    onChange(event.target.value === "" || !Number.isFinite(days) ? "" : Math.min(Math.max(days, 1), MAX_FILTER_DAYS));
                }}
                className="min-w-0 flex-1"
            />
            <span className="text-sm text-muted-foreground">days</span>
        </div>
    );
}
