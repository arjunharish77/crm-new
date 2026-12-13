import type { Mock } from "vitest";

// Existing connector tests supply full message/report fixtures through discovery. Reuse
// them for the new locked reread without consuming the provider/lease mock sequence.
// SQL isolation/locking/atomicity is covered by the independent real-PG worker checks.
export function communicationWorkerQueryOne(query: Mock, queryOne: Mock) {
  return async (sql: string, params: unknown[], client?: unknown) => {
    if (sql.includes("/* communication worker target */")) return { id: params[0] };
    if (sql.includes("/* communication worker message */") || sql.includes("/* communication worker report */")) {
      for (let i = query.mock.calls.length - 1; i >= 0; i--) {
        const rows = await query.mock.results[i]?.value;
        if (Array.isArray(rows)) {
          const row = rows.find((row: any) => row.id === params[0] && row.tenantId === params[1]);
          if (row) return row;
        }
      }
      return null;
    }
    return queryOne(sql, params, client);
  };
}
