// A recurring job whose last run is still going isn't started a second time beside it (BE-19): two runs of one
// job do the same work twice and slow each other down. The next tick tries again. A run that never ends (a
// connection that hangs) must not stop the job for good, so after `giveUpAfterMs` a new run may start.
// Inside one worker process; between processes the jobs' own claims decide.

export type TickSkipped = { skipped: "STILL_RUNNING"; runningForSeconds: number };

export function createTickGuard(giveUpAfterMs: number, now: () => number = Date.now) {
  const running = new Map<string, { since: number }>();
  return function guarded<T>(name: string, work: () => Promise<T>): Promise<T | TickSkipped> {
    const before = running.get(name);
    if (before && now() - before.since < giveUpAfterMs) {
      return Promise.resolve({ skipped: "STILL_RUNNING", runningForSeconds: Math.round((now() - before.since) / 1000) });
    }
    const mine = { since: now() };
    running.set(name, mine);
    return (async () => work())().finally(() => {
      // An older run that ends late must not clear the newer one's mark.
      if (running.get(name) === mine) running.delete(name);
    });
  };
}
