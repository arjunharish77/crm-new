/** How long one workspace, address or app may take in one pass of a worker's tick. */
export const GROUP_PASS_MS = 10_000;

/**
 * Works through items group by group: the items of one group one after another, up to `atOnce` groups at the same
 * time, so a slow one (a mail server, a web address) holds up only its own. A group ends early when `work` says
 * "STOP" or fails; the others finish, and then the first failure is thrown.
 *
 * `groupMs`: a group that has been at it this long takes no further item, so a slow one doesn't keep the whole
 * pass waiting while new work for the others comes in. True when one was cut short like that: there is more to do.
 */
export async function inGroups<T>(items: readonly T[], groupOf: (item: T) => string, atOnce: number, work: (item: T) => Promise<"STOP" | void>, groupMs = Infinity): Promise<boolean> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = groupOf(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  const waiting = [...groups.values()];
  const failures: unknown[] = [];
  let cut = false;
  const worker = async () => {
    for (let group = waiting.shift(); group; group = waiting.shift()) {
      const stopAt = Date.now() + groupMs;
      try {
        for (const [index, item] of group.entries()) {
          if (index && Date.now() >= stopAt) { cut = true; break; }
          if ((await work(item)) === "STOP") break;
        }
      } catch (error) {
        failures.push(error);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(atOnce, waiting.length) }, worker));
  if (failures.length) throw failures[0];
  return cut;
}
