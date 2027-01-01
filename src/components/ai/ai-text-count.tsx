import { AI_TEXT_MAX_CHARACTERS } from "@/lib/ai-spend-words";

/** Under a text for the AI assistant: how long it is, only once it comes near the most the server takes. */
export function AiTextCount({ id, text }: { id: string; text: string }) {
    const length = text.trim().length;
    if (length < AI_TEXT_MAX_CHARACTERS * 0.9) return null;
    const over = length > AI_TEXT_MAX_CHARACTERS;
    return (
        <p id={id} role="status" className={`text-xs tabular-nums ${over ? "text-destructive" : "text-muted-foreground"}`}>
            {`${length.toLocaleString("en-IN")} of ${AI_TEXT_MAX_CHARACTERS.toLocaleString("en-IN")} characters${over ? ". Shorten it to go on." : ""}`}
        </p>
    );
}
