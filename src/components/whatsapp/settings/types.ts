import type { TemplateComponent, TemplateField } from "@/lib/whatsapp/templates";

export type NumberRow = { id: string; displayPhone: string; verifiedName: string | null; quality: string | null; isDefault: boolean; isActive: boolean };
export type Connection = {
    id: string; provider: "META" | "ENGATI"; name: string; status: "ACTIVE" | "DISABLED"; accountId: string; health: "OK" | "ERROR" | "UNCHECKED"; healthMessage: string | null;
    checkedAt: string | null; webhookVerifiedAt: string | null; lastWebhookAt: string | null; templatesSyncedAt: string | null; webhookPath: string; numbers: NumberRow[];
};
export type WhatsAppSettings = { unknownNumbers: "LIST" | "CREATE_LEAD"; partnerAccess: boolean; connections: Connection[] };
export type AdminTemplate = {
    id: string; connectionId: string; name: string; language: string; category: string; status: string; components: TemplateComponent[];
    variables: Record<string, { source: string; value?: string }>; isHidden: boolean; fields: TemplateField[]; blockedReason: string | null;
};
export type Webhook = { path: string; verifyToken: string };
