import { createHash } from "crypto";

// Automation "split_test" step: a deterministic roll per enrollment instead of Math.random() (P3 WP-3I, the
// split_test finding; P3_PLAN WP-3N "deterministic split_test"). The key is the automation, the record and
// the step, so the same record always takes the same branch of that step: a run resumed after a wait, a
// re-run, and the step log all agree, and the split is stable for reporting. Different automations and
// steps roll independently.

/** The enrollment key of a split step: automation id, record type and id, step id. */
export function splitTestKey(input: { automationId?: string | null; entityType?: string | null; entityId?: string | null; nodeId: string }): string {
  return [input.automationId ?? "", input.entityType ?? "", input.entityId ?? "", input.nodeId].join("\u0000");
}

/** A stable value in [0, 100) for the key (first 8 bytes of SHA-256, scaled). */
export function splitTestRoll(key: string): number {
  const value = createHash("sha256").update(`split_test\u0000${key}`, "utf8").digest().readBigUInt64BE(0);
  return Number(value % BigInt(1_000_000)) / 10_000;
}

/** A stable index in [0, count) for the key. */
export function splitTestIndex(key: string, count: number): number {
  if (!(count > 0)) return 0;
  return Math.min(count - 1, Math.floor((splitTestRoll(key) / 100) * count));
}
