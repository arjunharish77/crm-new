import { execute } from "@/lib/db/query";

/** Before a lead goes: the codes that forms and portal enquiries sent to its addresses. The emails that carried them go with those of booking (booking/erase.ts). */
export const eraseVisitorCodes = (tenantId: string, leadId: string): Promise<number> =>
  execute(`delete from "VisitorCode" v using "Lead" l where v."tenantId" = $1 and l."tenantId" = $1 and l.id = $2 and v.destination in (lower(trim(l.email)), l.phone)`, [tenantId, leadId]);
