import type { BlankSetting, SetupState, TemplateType } from "@/lib/whatsapp/blanks";
import type { TemplateComponent, TemplateField } from "@/lib/whatsapp/templates";

/** `teamIds`: the teams that may start chats from the number (null: everyone); `defaultForTeamIds`: the teams whose new chats start from it (W16). */
export type NumberRow = { id: string; displayPhone: string; verifiedName: string | null; quality: string | null; isDefault: boolean; isActive: boolean; teamIds: string[] | null; defaultForTeamIds: string[] };
export type TeamRow = { id: string; name: string };
export type Connection = {
    id: string; provider: "META" | "ENGATI"; name: string; status: "ACTIVE" | "DISABLED"; accountId: string; health: "OK" | "ERROR" | "UNCHECKED"; healthMessage: string | null;
    checkedAt: string | null; webhookVerifiedAt: string | null; lastWebhookAt: string | null; templatesSyncedAt: string | null; webhookPath: string; numbers: NumberRow[];
    /** The Meta app's id (owner, 26 Dec 2026): needed only to give Meta the sample file of a new template with a picture, video or file on top. */
    appId: string | null;
};
export type WhatsAppSettings = { unknownNumbers: "LIST" | "CREATE_LEAD"; partnerAccess: boolean; teams: TeamRow[]; connections: Connection[] };
export type AdminTemplate = {
    id: string; connectionId: string; name: string; language: string; category: string; status: string; components: TemplateComponent[];
    variables: Record<string, BlankSetting>; isHidden: boolean; fields: TemplateField[]; blockedReason: string | null;
    /** Whether every blank can be filled (W12); what its heading and buttons are; the numbers it may be sent from, null for every number of its account (W14). */
    setup: SetupState; type: TemplateType; numberIds: string[] | null;
    /** W15. A login-code template: `blockedReason` says it goes only from an automation; an automation step can send it. */
    automationOnly?: boolean;
    /** Something to know about a template that can be sent (its form button goes without data). */
    note?: string | null;
};
export type TemplatePage = {
    templates: AdminTemplate[]; total: number; page: number; pageSize: number;
    facets: { statuses: string[]; categories: string[]; types: TemplateType[]; providers: string[]; needsSetup: number; oldRule: number; all: number };
};
export type Webhook = { path: string; verifyToken: string };
