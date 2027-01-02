// The modules a workspace has, as they were read together with the signed-in person (audit January 2027, BE-104), so
// that the module checks of a request needn't ask the database again. Kept beside the person, not on them: the
// browser's answer stays as it is, and a copy, a made-up person or one that was stored doesn't carry them.
//
// Only a request's own person gets them (auth.ts). A background job's person (acting-user.ts) doesn't: a job can run
// for long after it was loaded. A request that takes long asks the database again too.
export const MODULES_KNOWN_MS = 15_000;

export type LoadedModuleRow = { moduleKey: string; status: string; trialEndsAt: string | null };
type Loaded = { tenantId: string; rows: Map<string, LoadedModuleRow>; at: number };

const loaded = new WeakMap<object, Loaded>();
const ofRequest = new WeakMap<object, Loaded>();

/** Called where the person is loaded. Nothing answers from it until `giveModulesToRequest`. */
export function rememberLoadedModules(person: object, tenantId: string, rows: LoadedModuleRow[], at: number) {
  loaded.set(person, { tenantId, rows: new Map(rows.map((row) => [row.moduleKey, row])), at });
}

/** `user` is the person of the request that is being answered, made from `person` (or a copy of them for a part of it). */
export function giveModulesToRequest(person: object, user: object) {
  const modules = loaded.get(person) ?? ofRequest.get(person);
  if (modules) ofRequest.set(user, modules);
}

/** What is saved for this module, null when nothing is; undefined when it isn't known here and the database has to be asked. */
export function moduleRowOfRequest(user: { tenantId?: string | null }, moduleKey: string): LoadedModuleRow | null | undefined {
  const modules = ofRequest.get(user);
  if (!modules || modules.tenantId !== user.tenantId || Date.now() - modules.at > MODULES_KNOWN_MS) return undefined;
  return modules.rows.get(moduleKey) ?? null;
}
