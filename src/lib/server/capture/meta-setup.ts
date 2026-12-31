import { execute } from "@/lib/db/query";
import { configFrom, keysFrom, keysOf, listConnections, readConnection, saveConnection, type Connection, type ConnectionInput, type GoogleKeys, type MetaKeys } from "@/lib/server/capture/connections";
import { lookAtGoogle } from "@/lib/server/capture/google-ads";
import { followPage, forgetPageTokens, lookAtMeta, switchHookOn } from "@/lib/server/capture/meta";
import { readSource, SourceError } from "@/lib/server/capture/sources";

// Connecting: the keys are tried first and saved only when they work.

/** Makes a connection, or changes one: keys left empty stay as they are. */
export async function connect(user: { id: string; tenantId: string }, id: string | null, input: ConnectionInput) {
  const before = id ? await readConnection(user.tenantId, id) : null;
  if (id && (!before || before.kind !== input.kind)) throw new Error("CONNECTION_NOT_FOUND");
  const config = configFrom(input), keys = keysFrom(input.kind, input.keys, before ? keysOf<MetaKeys & GoogleKeys>(before) : {});
  const found = input.kind === "META" ? await lookAtMeta(keys as MetaKeys) : await lookAtGoogle(config, keys as GoogleKeys);
  const at = await saveConnection(user, id, input, keys, { ...config, ...found });
  forgetPageTokens();
  // Leads that wait for a key that works needn't wait any longer.
  if (id && input.kind === "META") await execute(`update "CaptureEvent" e set "nextAttemptAt" = now() from "CaptureSource" s where s.id = e."sourceId" and s."tenantId" = $1 and s."connectionId" = $2 and e."tenantId" = $1 and e.status = 'WAITING' and e."nextAttemptAt" > now()`, [user.tenantId, id]);
  // Nor need those that were missed or given up on meanwhile: the last week is looked through again.
  if (id && input.kind === "META") await execute(`update "CaptureSource" set "sweptAt" = null, "sweepTriedAt" = null where "tenantId" = $1 and "connectionId" = $2 and "archivedAt" is null`, [user.tenantId, id]);
  // Meta checks the address while it is being switched on, so the connection has to be there first.
  if (input.kind === "META") await switchHookOn((await readConnection(user.tenantId, at)) as Connection);
  return { id: at, connections: await listConnections(user.tenantId) };
}
/** The page of a Meta source tells the app about new leads. Words for the admin when that doesn't work: the hourly look still finds them. */
export async function followPageOf(tenantId: string, sourceId: string): Promise<string | null> {
  const source = await readSource(tenantId, sourceId);
  if (source?.kind !== "META" || !source.connectionId || !source.settings.page) return null;
  const connection = await readConnection(tenantId, source.connectionId);
  if (!connection) return null;
  try { await followPage(connection, source.settings.page.id); return null; }
  catch (error) { if (error instanceof SourceError) return `Saved. ${error.message} New leads are fetched once an hour until then.`; throw error; }
}
