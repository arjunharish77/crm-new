import { queryOne, type Queryable } from "@/lib/db/query";
import type { ChangeSource } from "@/lib/change-source";

// The source an automation run writes under: a journey's own automation is shown as the journey,
// every other one by its name. Looked up once per run.
export async function automationChangeSource(
  tenantId: string | null,
  automation: { id?: string | null; name?: string | null },
  client?: Queryable,
): Promise<ChangeSource | null> {
  if (!automation.id) return null;
  const journey = tenantId
    ? await queryOne<{ id: string; name: string | null }>(
        `select id, name from "MarketingJourney" where "tenantId" = $1 and "automationId" = $2 limit 1`,
        [tenantId, automation.id],
        client,
      )
    : null;
  if (journey) return { kind: "JOURNEY", id: journey.id, label: journey.name ?? null };
  return { kind: "AUTOMATION", id: automation.id, label: automation.name ?? null };
}
