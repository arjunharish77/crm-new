import type { ProofWay } from "@/lib/booking/settings";

// What a form's page and the server say to each other about a code. Small on purpose: every visitor's browser loads it.

/** The code goes along in the body of the entry, never in a cookie: a form embedded in another site may not have any. */
export const FORM_CODE_FIELD = "_code";
/** `code` of the answer (status 428) to an entry that needs a code first. Nothing was kept of it. */
export const CODE_NEEDED = "CODE_NEEDED";
/** `code` of the answer (status 409) when a code is asked for that isn't needed any more: the entry can go without. */
export const CODE_NOT_NEEDED = "CODE_NOT_NEEDED";
/** One way a visitor can get their code, and where it goes: what they typed themselves. */
export type CodeWay = { way: ProofWay; to: string };
