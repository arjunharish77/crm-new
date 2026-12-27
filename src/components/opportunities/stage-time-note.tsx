import { dayCount, stageTime, type StageRules } from "@/lib/stage-rules";
import { cn } from "@/lib/utils";

/**
 * How long an opportunity has been in a stage that has a time limit; nothing for a stage without one.
 * `onlyOver`: only once the limit has passed (board cards).
 */
export function StageTimeNote({ since, stage, onlyOver = false, className }: {
    since: string | null | undefined;
    stage: { isClosed?: boolean; rules?: StageRules } | null | undefined;
    onlyOver?: boolean;
    className?: string;
}) {
    const limit = stage?.isClosed ? null : stage?.rules?.days;
    const time = limit ? stageTime(since, limit) : null;
    if (!time || (onlyOver && !time.over)) return null;
    return (
        <p className={cn("text-xs", time.over ? "text-destructive" : "text-muted-foreground", className)}>
            {onlyOver ? `${dayCount(time.over)} over the stage's limit` : `${dayCount(time.days)} in this stage; it should move on within ${dayCount(limit!)}.`}
        </p>
    );
}
