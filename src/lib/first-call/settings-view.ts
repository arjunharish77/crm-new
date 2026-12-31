import type { PersonState } from "./people";
import type { FirstCallSettings, FirstCallStart, RuleInput } from "./rules";

// What the settings page of first calls gets from the server. Client-safe.

export type RuleShown = RuleInput & { id: string; version: number; /** What keeps the rule from working as it is set up. */ problems: string[]; /** Students it is calling now. */ open: number };
export type Template = { id: string; name: string; text: string; fields: Array<{ key: string; label: string }>; numbers?: Array<{ id: string; name: string }>; note?: string };
export type Choice = { id: string; name: string };
export type FirstCallOptions = {
  teams: Choice[]; people: Choice[]; opportunityTypes: Choice[]; bots: Choice[]; /** Lead sources in use, the most common first. */ sources: string[]; templates: { sms: Template[]; whatsapp: Template[] };
  /** DIALS: the phone system starts calls. BY_HAND: people dial themselves. OFF: the phone system is switched off, so no call starts. */
  phone: "DIALS" | "BY_HAND" | "OFF"; sms: boolean; whatsapp: boolean; bookingPages: boolean; holidays: number;
};
export type FirstCallSetup = { rules: RuleShown[]; settings: FirstCallSettings; settingsVersion: number; options: FirstCallOptions };

export type TryAnswer = {
  lead: string; start: FirstCallStart; opportunity: string | null; rule: { id: string; name: string } | null; /** Switched off, but they would fit too. */ off: string[];
  /** When the first call would be made: null is at once. */ at: string | null; people: Array<{ id: string; name: string; state: PersonState; isOwner: boolean }>; /** Why nothing would start although a rule fits. */ stops: string | null;
};
