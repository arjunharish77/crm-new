import { executeAsSystem, queryAsSystem } from "@/lib/db/query";
import {
  encryptSecretAtRest, isSealedForCurrentWrite, looksLikeSecretEnvelope, looksSealedSecret, openSecretWithoutRecord, sealedKeyIdOf,
  SECRET_JSON_ENVELOPE_KEY, type SecretContext,
} from "@/lib/server/secret-encryption";
import { getSecretKeyring, LEGACY_V1_KEY_ID, secretWriteFormat } from "@/lib/server/secret-keyring";
import { credentialRef, SECRET_LOCATIONS, type SecretLocation } from "@/lib/server/secret-locations";

// G5 §4.2: the rewrap job (replaces the old plaintext backfill, secret-backfill.ts). Driven by the
// registry, so it covers every registered location. For each value: plain text -> sealed,
// v1 -> current, v2 under an older key -> current, current -> opened to prove it still reads.
// - Rows are read in batches of 100 (keyset by id) on the system pool; values stay in process
//   memory and are never printed or logged: the report holds ids, purposes, key ids and counts.
// - Each value is opened and re-sealed with the same AAD context (its purpose and workspace).
// - Each row update is compare-and-swap on the columns it read, so a concurrent save wins and the
//   rewrap never overwrites it. That save is NOT necessarily under the current key (a writer may
//   copy an existing ciphertext, as the telephony settings save did), so the final clean dry run
//   after the real run is mandatory (docs/runbooks/SECRET_KEYS.md). Re-running is harmless.
// - Never rewraps v2 to v1: with SECRET_WRITE_FORMAT=v1 (or unset) the job refuses to run once a
//   v2 key-check row exists, and a v2 value met under v1 is always kept as stored (review item 6).
// - A value with a `v<n>:` prefix that doesn't parse is reported as unreadable, never re-sealed as
//   plain text (review M1).
// - A value that can't be opened (retired key, tampered, moved) is never blanked or overwritten:
//   the row is reported for manual action (the workspace re-enters the credential).
// - One platform audit row at start and one at finish (counts only).

export type RewrapFailure = { id: string; tenantId: string | null; column: string; field: string | null; code: string };
export type RewrapEntryReport = {
  purpose: string;
  table: string;
  rows: number;
  /** Values found, by state: plain, v1, or the v2 key id. */
  values: Record<string, number>;
  rewrapped: number;
  rowsUpdated: number;
  /** Rows whose CAS update lost to a concurrent write (left as the concurrent writer saved them). */
  raced: number;
  failed: RewrapFailure[];
};
export type RewrapReport = {
  dryRun: boolean;
  tenantId: string | null;
  writeFormat: "v1" | "v2";
  currentKeyId: string;
  entries: RewrapEntryReport[];
  totals: { rows: number; rewrapped: number; rowsUpdated: number; raced: number; failed: number; remaining: number };
};

export type RewrapOptions = {
  tenantId?: string;
  dryRun?: boolean;
  batchSize?: number;
  pauseMs?: number;
  /** Limit to some registry entries (tests and the harness). Default: every rewrappable entry. */
  purposes?: string[];
  /** Write the start/finish platform audit rows (default true). */
  audit?: boolean;
  /** Called between batches. */
  onBatch?: (purpose: string, batch: number) => Promise<void> | void;
  /** Read-only callers (scripts/secrets-keycheck.ts retire) may scan under any write format. */
  allowAnyFormat?: boolean;
  /** Called after a row was read and re-sealed, just before its compare-and-swap update (the native harness races an admin save here). */
  beforeUpdate?: (purpose: string, rowId: string) => Promise<void> | void;
};

type Row = Record<string, unknown> & { __id: string; __tenant: string | null };
type Processed = { next: unknown; changed: boolean };

const quote = (name: string) => {
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) throw new Error("SECRET_REWRAP_IDENTIFIER_INVALID");
  return `"${name}"`;
};

function stateOf(value: string): string {
  return sealedKeyIdOf(value) ?? (looksSealedSecret(value) ? "malformed" : "plain");
}

class ValueWork {
  changed = false;
  constructor(private entry: RewrapEntryReport, private row: Row, private ctx: SecretContext) {}

  /** Returns the value to store: the same string, or a re-sealed one. Never blanks a value. */
  scalar(value: unknown, column: string, field: string | null): unknown {
    if (typeof value !== "string" || value === "") return value;
    const state = stateOf(value);
    this.entry.values[state] = (this.entry.values[state] ?? 0) + 1;
    if (!looksSealedSecret(value)) {
      this.entry.rewrapped += 1;
      this.changed = true;
      return encryptSecretAtRest(value, this.ctx);
    }
    let plain: string;
    try {
      plain = openSecretWithoutRecord(value, this.ctx);
    } catch (error) {
      this.entry.failed.push({ id: this.row.__id, tenantId: this.row.__tenant, column, field, code: (error as { code?: string }).code ?? "SECRET_DECRYPT_FAILED" });
      return value;
    }
    if (isSealedForCurrentWrite(value)) return value;
    // Never downgrade: a v2 value met while writers emit v1 is kept as stored.
    if (state !== "v1" && secretWriteFormat() === "v1") return value;
    this.entry.rewrapped += 1;
    this.changed = true;
    return encryptSecretAtRest(plain, this.ctx);
  }
}

function processValue(location: SecretLocation, column: string, stored: unknown, work: ValueWork): Processed {
  const shape = location.shape;
  if (shape.kind === "object-store") return { next: stored, changed: false }; // rewrapped by its owner (below)
  if (shape.kind === "scalar") {
    const next = work.scalar(stored, column, null);
    return { next, changed: next !== stored };
  }
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return { next: stored, changed: false };
  const object = stored as Record<string, unknown>;
  if (shape.kind === "json-envelope") {
    if (Object.keys(object).length === 0) return { next: stored, changed: false };
    if (looksLikeSecretEnvelope(object)) {
      const sealed = object[SECRET_JSON_ENVELOPE_KEY];
      const next = work.scalar(sealed, column, SECRET_JSON_ENVELOPE_KEY);
      return next === sealed ? { next: stored, changed: false } : { next: { [SECRET_JSON_ENVELOPE_KEY]: next }, changed: true };
    }
    // Legacy plain JSON bag: sealed as one envelope.
    const next = work.scalar(JSON.stringify(object), column, null);
    return { next: { [SECRET_JSON_ENVELOPE_KEY]: next }, changed: true };
  }
  const copy: Record<string, unknown> = { ...object };
  let changed = false;
  if (shape.kind === "json-field") {
    for (const field of shape.fields) {
      if (!(field in copy)) continue;
      const next = work.scalar(copy[field], column, field);
      if (next !== copy[field]) { copy[field] = next; changed = true; }
    }
  } else if (shape.kind === "json-array-values") {
    for (const field of shape.fields) {
      if (!Array.isArray(copy[field])) continue;
      copy[field] = (copy[field] as unknown[]).map((item, index) => {
        if (!item || typeof item !== "object") return item;
        const row = item as Record<string, unknown>;
        const next = work.scalar(row.value, column, `${field}[${index}].value`);
        if (next === row.value) return item;
        changed = true;
        return { ...row, value: next };
      });
    }
  } else {
    for (const [field, value] of Object.entries(copy)) {
      const next = work.scalar(value, column, field);
      if (next !== value) { copy[field] = next; changed = true; }
    }
  }
  return { next: changed ? copy : stored, changed };
}

async function rewrapEntry(location: SecretLocation, options: RewrapOptions, report: RewrapEntryReport) {
  const batchSize = Math.min(Math.max(options.batchSize ?? 100, 1), 1000);
  const id = quote(location.idColumn);
  const table = quote(location.table);
  const tenantColumn = location.tenantColumn ? quote(location.tenantColumn) : null;
  const columns = location.columns.map(quote);
  const jsonb = location.shape.kind !== "scalar";
  const filters = [location.where ?? "true"];
  const args: unknown[] = [];
  if (options.tenantId) {
    if (!tenantColumn) return; // platform-only location: nothing belongs to a workspace
    args.push(options.tenantId);
    filters.push(`${tenantColumn} = $${args.length}`);
  }
  let after = "";
  for (let batch = 0; ; batch += 1) {
    const rows = await queryAsSystem<Row>(
      `select ${id}::text as "__id", ${tenantColumn ? `${tenantColumn}::text` : "null::text"} as "__tenant", ${columns.join(", ")}
       from ${table} where ${filters.join(" and ")} and ${id}::text > $${args.length + 1}
       order by ${id}::text limit ${batchSize}`,
      [...args, after],
    );
    if (!rows.length) break;
    after = rows[rows.length - 1].__id;
    for (const row of rows) {
      report.rows += 1;
      if (location.tenantColumn && !row.__tenant && !location.platformWhenNull) {
        // A workspace-owned location with no workspace: can't build its AAD context. Reported, untouched.
        report.failed.push({ id: row.__id, tenantId: null, column: location.columns[0], field: null, code: "SECRET_SCOPE_MISSING" });
        continue;
      }
      const ctx: SecretContext = { purpose: location.purpose, tenantId: row.__tenant ?? null, ref: credentialRef(location.purpose, row.__id) };
      const work = new ValueWork(report, row, ctx);
      const nextValues = location.columns.map(column => processValue(location, column, row[column], work));
      if (!nextValues.some(value => value.changed) || options.dryRun) continue;
      await options.beforeUpdate?.(location.purpose, row.__id);
      const set = location.columns.map((column, index) => `${quote(column)} = $${index + 1}${jsonb ? "::jsonb" : ""}`);
      const base = location.columns.length;
      const cas = location.columns.map((column, index) => `${quote(column)} is not distinct from $${base + 2 + index}${jsonb ? "::jsonb" : ""}`);
      const encode = (value: unknown) => (jsonb ? (value === null || value === undefined ? null : JSON.stringify(value)) : value ?? null);
      const updated = await executeAsSystem(
        `update ${table} set ${set.join(", ")} where ${id}::text = $${base + 1} and ${cas.join(" and ")}`,
        [...nextValues.map(value => encode(value.next)), row.__id, ...location.columns.map(column => encode(row[column]))],
      );
      if (updated === 1) report.rowsUpdated += 1;
      else report.raced += 1;
    }
    await options.onBatch?.(location.purpose, batch);
    if (rows.length < batchSize) break;
    if (options.pauseMs !== 0) await new Promise(resolve => setTimeout(resolve, options.pauseMs ?? 50));
  }
}

// Object-store locations (secret-locations.ts): the sealed value is a private storage object, so the
// column-based pass above can't move it. Each has an owner function with the same contract: batches,
// open with the same AAD context, re-seal under the current key, compare-and-swap the row's key-id
// column, never overwrite or blank a value it can't open, report counts only.
export type ObjectStoreRewrapOptions = Pick<RewrapOptions, "tenantId" | "dryRun" | "batchSize" | "beforeUpdate">;
const OBJECT_STORE_REWRAPPERS: Record<string, () => Promise<(options: ObjectStoreRewrapOptions, report: RewrapEntryReport) => Promise<void>>> = {
  comm_sent_snapshot: async () => (await import("@/lib/server/comm-sent-snapshots")).rewrapSentSnapshots,
};

async function rewrapObjectStore(location: SecretLocation, options: RewrapOptions, report: RewrapEntryReport) {
  const load = OBJECT_STORE_REWRAPPERS[location.location];
  if (!load) throw new Error(`SECRET_REWRAP_OBJECT_STORE_UNHANDLED: ${location.location}`);
  const rewrap = await load();
  await rewrap({ tenantId: options.tenantId, dryRun: options.dryRun, batchSize: options.batchSize, beforeUpdate: options.beforeUpdate }, report);
}

async function audit(action: "SECRET_REWRAP_STARTED" | "SECRET_REWRAP_FINISHED", tenantId: string | null, metadata: Record<string, unknown>) {
  const { writePlatformAuditStandalone } = await import("@/lib/server/platform-audit");
  await writePlatformAuditStandalone({
    actor: { kind: "SYSTEM", job: "secret-rewrap" }, action, channel: "CLI", outcome: "SUCCEEDED",
    target: { type: "SECRET_REWRAP", id: null, tenantId }, metadata,
  });
}

/** Rewraps every registered location (or `purposes`), optionally one workspace, optionally dry. */
export async function rewrapSecrets(options: RewrapOptions = {}): Promise<RewrapReport> {
  const writeFormat = secretWriteFormat();
  const keyring = getSecretKeyring();
  if (writeFormat === "v1" && !options.allowAnyFormat) {
    // Once a v2 key-check row exists (rollout step 1 onwards) the rewrap only runs toward v2.
    const v2Rows = await queryAsSystem<{ n: number }>(`select count(*)::int as n from "SecretKeyCheck" where "keyId" <> $1`, [LEGACY_V1_KEY_ID]);
    if ((v2Rows[0]?.n ?? 0) > 0) throw new Error("SECRET_REWRAP_FORMAT_DOWNGRADE: SECRET_WRITE_FORMAT is v1 (or unset) but v2 keys are in use; set SECRET_WRITE_FORMAT=v2");
  }
  const dryRun = options.dryRun ?? false;
  const tenantId = options.tenantId ?? null;
  const locations = SECRET_LOCATIONS.filter(entry => entry.rewrap !== false && (!options.purposes || options.purposes.includes(entry.purpose)));
  if (options.audit !== false) await audit("SECRET_REWRAP_STARTED", tenantId, { dryRun, writeFormat, currentKeyId: keyring.current, purposes: locations.map(entry => entry.purpose) });
  const entries: RewrapEntryReport[] = [];
  for (const location of locations) {
    const report: RewrapEntryReport = { purpose: location.purpose, table: location.table, rows: 0, values: {}, rewrapped: 0, rowsUpdated: 0, raced: 0, failed: [] };
    if (location.shape.kind === "object-store") await rewrapObjectStore(location, { ...options, dryRun }, report);
    else await rewrapEntry(location, { ...options, dryRun }, report);
    entries.push(report);
  }
  const sum = (pick: (entry: RewrapEntryReport) => number) => entries.reduce((total, entry) => total + pick(entry), 0);
  const result: RewrapReport = {
    dryRun, tenantId, writeFormat, currentKeyId: keyring.current, entries,
    totals: {
      rows: sum(entry => entry.rows), rewrapped: sum(entry => entry.rewrapped), rowsUpdated: sum(entry => entry.rowsUpdated),
      raced: sum(entry => entry.raced), failed: sum(entry => entry.failed.length),
      // Values still not sealed for the current write after this run (dry run: before it).
      remaining: dryRun ? sum(entry => entry.rewrapped) : sum(entry => entry.raced),
    },
  };
  if (options.audit !== false) {
    await audit("SECRET_REWRAP_FINISHED", tenantId, {
      dryRun, writeFormat, currentKeyId: keyring.current, totals: result.totals,
      entries: entries.map(entry => ({ purpose: entry.purpose, rows: entry.rows, values: entry.values, rewrapped: entry.rewrapped, rowsUpdated: entry.rowsUpdated, raced: entry.raced, failed: entry.failed.length })),
    });
  }
  return result;
}
