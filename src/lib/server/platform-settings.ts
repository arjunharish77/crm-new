import { z } from "zod";
import { queryOneAsSystem } from "@/lib/db/query";
import { withPlatformAdminTransaction, writePlatformAuditRow } from "@/lib/server/platform-audit";

// Super Admin › Platform settings: what holds for every workspace. The route has checked the Super Admin; a
// change checks the saved membership again and writes the platform audit log in the same transaction.

export class PlatformSettingsError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}
export type PlatformSettings = { helpCentreVisible: boolean };
const input = z.strictObject({ helpCentreVisible: z.boolean() });

export async function getPlatformSettings(): Promise<PlatformSettings> {
  const row = await queryOneAsSystem<PlatformSettings>(`select "helpCentreVisible" from "PlatformSettings" where id = 'platform'`);
  return { helpCentreVisible: row?.helpCentreVisible !== false };
}

/** Whether the CRM may mention the help centre. When that can't be read, nothing is mentioned. */
export async function isHelpCentreVisible(): Promise<boolean> {
  try { return (await getPlatformSettings()).helpCentreVisible; } catch { return false; }
}

export async function savePlatformSettings(admin: { id: string }, raw: unknown, context: { requestId?: string | null; sourceIp?: string | null } = {}): Promise<PlatformSettings> {
  const parsed = input.safeParse(raw);
  if (!parsed.success) throw new PlatformSettingsError("The change couldn't be read. Try again.");
  const after = parsed.data;
  await withPlatformAdminTransaction(admin, { tenantId: null }, async (tx) => {
    await tx.query(`insert into "PlatformSettings" (id) values ('platform') on conflict (id) do nothing`);
    const before = (await tx.query<PlatformSettings>(`select "helpCentreVisible" from "PlatformSettings" where id = 'platform' for update`)).rows[0]!;
    if (before.helpCentreVisible === after.helpCentreVisible) return;
    await tx.query(`update "PlatformSettings" set "helpCentreVisible" = $1, "updatedBy" = $2, "updatedAt" = now() where id = 'platform'`, [after.helpCentreVisible, admin.id]);
    await writePlatformAuditRow(tx, {
      actor: { kind: "PLATFORM_ADMIN", userId: admin.id }, channel: "HTTP", requestId: context.requestId ?? null, sourceIp: context.sourceIp ?? null,
      action: after.helpCentreVisible ? "HELP_CENTRE_SHOWN" : "HELP_CENTRE_HIDDEN", target: { type: "PLATFORM_SETTINGS", id: "platform" }, before, after,
    }, { authorityClient: tx });
  });
  return after;
}
