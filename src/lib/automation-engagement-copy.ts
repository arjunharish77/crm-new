// Communications P3 WP-3N: client-safe wording for engagement triggers and "wait for engagement" steps
// (no server imports; shared by the builder and the server rules in automation-engagement.ts).

/** Shown wherever an automation reacts to opens (trigger picker, wait step, run record). */
export const OPEN_ESTIMATE_CAVEAT =
  "Opens are estimates: some email apps block the tracking image (opens missed), and privacy features and security scanners can load it without a person opening the email (opens counted).";

/** Shown for open and click triggers and steps. */
export const SUSPECTED_AUTOMATED_NOTE =
  "Security scanners can open links before a person does. Clicks and opens that look automated are ignored unless you include them; \"Communication: Suspected automated\" can also be tested in conditions.";

/** Shown for engagement triggers. */
export const ENGAGEMENT_TRIGGER_NOTE =
  "Runs for emails sent through Unnatify email, about a minute after the event. Unsubscribes have no campaign or link details.";
