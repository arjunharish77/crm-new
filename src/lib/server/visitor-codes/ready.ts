import { withTransaction } from "@/lib/db/transaction";
import { signInTemplateId } from "@/lib/server/portals/codes";
import { smsReady } from "@/lib/server/sms/code";
import { whatsAppState } from "@/lib/server/whatsapp/access";

/** Which ways of sending a code the workspace can use now. Not inside a transaction: it takes a connection of its own. */
export async function readyWays(tenantId: string): Promise<{ EMAIL: true; SMS: boolean; WHATSAPP: boolean }> {
  const [sms, whatsapp] = await Promise.all([
    smsReady(tenantId).catch(() => false),
    withTransaction({ id: "", tenantId }, async (tx) => (await whatsAppState(tx, tenantId)) === "ON" && !!(await signInTemplateId(tx, tenantId))).catch(() => false),
  ]);
  return { EMAIL: true, SMS: sms, WHATSAPP: whatsapp };
}
