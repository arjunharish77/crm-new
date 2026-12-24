import { query } from "@/lib/db/query";

// What an activity is, from its type's system key. Only the exact old names count for a type
// without a key: matching "contains call" counted every "Call Disposition" as a second call.
// A call and its disposition are separate activities (owner decision, 23 Dec 2026).

export type ActivityKind = "CALL" | "DISPOSITION" | "BOT_CALL" | "EMAIL" | "WHATSAPP" | "MEETING" | "OTHER";

const KIND_BY_KEY: Record<string, ActivityKind> = {
  CALL: "CALL",
  CALL_DISPOSITION: "DISPOSITION",
  VOICE_BOT: "BOT_CALL",
  EMAIL: "EMAIL",
  WHATSAPP: "WHATSAPP",
};

const KIND_BY_NAME: Record<string, ActivityKind> = {
  call: "CALL",
  "phone call": "CALL",
  "call (logged manually)": "CALL",
  "call disposition": "DISPOSITION",
  email: "EMAIL",
  "email (logged manually)": "EMAIL",
  whatsapp: "WHATSAPP",
  meeting: "MEETING",
};

export function activityKind(type: { systemKey?: string | null; name?: string | null } | null | undefined): ActivityKind {
  if (type?.systemKey) return KIND_BY_KEY[type.systemKey] ?? "OTHER";
  return KIND_BY_NAME[String(type?.name ?? "").trim().toLowerCase()] ?? "OTHER";
}

export type ActivityTypeInfo = { id: string; name: string; kind: ActivityKind };

export async function loadActivityTypes(tenantId: string): Promise<Map<string, ActivityTypeInfo>> {
  const rows = await query<{ id: string; name: string; systemKey: string | null }>(
    `select id, name, "systemKey" from "ActivityType" where "tenantId" = $1`,
    [tenantId],
  );
  return new Map(rows.map((row) => [row.id, { id: row.id, name: row.name, kind: activityKind(row) }]));
}
