import { Sparkles } from "lucide-react";
import type { AiMark } from "@/lib/automation-ai-mark";
import { cn } from "@/lib/utils";
import { formatWorkspaceDate } from "@/lib/date-format";

/** "Written with Claude, an AI app, for Asha Rao on 28/12/2026." */
export const aiMarkSentence = (mark: AiMark) => `Written with ${mark.app}, an AI app, for ${mark.forName} on ${formatWorkspaceDate(mark.at)}.`;

/** One line that says an AI app wrote this draft, and what the person has to do before it goes live. */
export function AiDraftNotice({ mark, todo, className }: { mark: AiMark; todo: string; className?: string }) {
    return (
        <p role="note" className={cn("flex min-w-0 items-start gap-2 text-sm", className)}>
            <Sparkles className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="min-w-0 break-words">{aiMarkSentence(mark)} <span className="font-medium">{todo}</span></span>
        </p>
    );
}
