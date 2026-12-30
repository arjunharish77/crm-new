import { toast } from "sonner";

/** To the clipboard, and says so. */
export async function copyWords(text: string, said = "Copied") {
    try { await navigator.clipboard.writeText(text); toast.success(said); } catch { toast.error("It couldn't be copied. Select it and copy it yourself."); }
}
