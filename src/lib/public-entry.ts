import type { ProofWay } from "@/lib/booking/settings";

/**
 * Set on the actor of everything that somebody without an account caused by sending a public form or the enquiry of a
 * portal: `actor.publicEntry`. It goes along with the lead, opportunity, activity and task made from it, into
 * assignment, automations and the first call. `provenBy`: how the person proved the address they typed, null when they
 * didn't. Nothing in the record itself depends on it. Client-safe: no server imports.
 */
export type PublicEntry = { source: "FORM" | "PORTAL"; /** The form or the portal. */ sourceId: string; provenBy: ProofWay | null };
