/**
 * WhatsApp inbox, "Waiting for a reply": works out "waitingSince" again for every chat (migration 0212).
 *
 * Run once after the release that brings 0212, when the web and worker containers of the version before it
 * have stopped, and again after any rollback and roll-forward: the older version stores messages without
 * keeping this column, so a chat it touched meanwhile would be missing from the Waiting list (or stay on
 * it) until its next message. Safe at any time and as often as wanted: the value is worked out from the
 * chat's own messages, and only chats where it differs are written. No message is read out, sent or changed.
 *
 *   node_modules/.bin/tsx scripts/ops/whatsapp-waiting-repair.ts
 *
 * Prints one line: how many workspaces were looked at and how many chats were corrected.
 */
import { closePool } from "../../src/lib/db/pool";
import { queryAsSystem } from "../../src/lib/db/query";
import { inWorkspace } from "../../src/lib/server/whatsapp/access";
import { syncWaitingForWorkspace } from "../../src/lib/server/whatsapp/waiting";

async function main() {
  const workspaces = await queryAsSystem<{ tenantId: string }>(`select distinct "tenantId" from public."WhatsAppConversation" order by 1`);
  const waiting = async () => new Map((await queryAsSystem<{ id: string; since: string | null }>(`select id, "waitingSince"::text as since from public."WhatsAppConversation"`)).map((row) => [row.id, row.since]));
  const before = await waiting();
  for (const { tenantId } of workspaces) await inWorkspace(tenantId, (tx) => syncWaitingForWorkspace(tx, tenantId));
  const after = await waiting();
  const corrected = [...after].filter(([id, since]) => before.has(id) && before.get(id) !== since).length;
  console.log(`WhatsApp waiting repair: ${workspaces.length} workspace(s) looked at, ${corrected} chat(s) corrected.`);
}

main().then(() => closePool()).then(() => process.exit(0), (error) => { console.error(error instanceof Error ? error.message : error); process.exit(1); });
