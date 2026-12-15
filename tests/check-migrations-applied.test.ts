import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

// Phase B B2-4 review: the pre-deploy ledger check shows why a migration failed.
async function run(rows: Array<{ id: string; checksum: string; status: string; error?: string | null }>) {
  const output: string[] = [];
  let exitCode: number | undefined;
  const client = {
    query: async (sql: string) => (sql.includes("to_regclass") ? { rows: [{ ledger: "SchemaMigration" }] } : (expect(sql).toContain('"error"'), { rows })),
  };
  const sandbox = {
    require: (name: string) =>
      name === "fs" ? { readFileSync: () => "select 1;" }
        : name === "path" ? path
          : name === "./db-utils" ? { directDatabaseUrl: () => "postgresql://x@localhost/x", checksum: () => "sum", withClient: async (_: string, fn: (c: typeof client) => Promise<void>) => fn(client), migrationFiles: () => ["/m/0170_a.sql", "/m/0171_b.sql"] }
            : undefined,
    process: { exit: (code: number) => { exitCode = code; } },
    console: { log: (line: string) => output.push(line), error: (line: unknown) => output.push(String(line)) },
  };
  vm.runInNewContext(readFileSync("scripts/check-migrations-applied.js", "utf8"), sandbox);
  await new Promise((resolve) => setTimeout(resolve, 10));
  return { output: output.join("\n"), exitCode };
}

describe("check-migrations-applied.js", () => {
  it("prints the recorded error of a FAILED migration on one line", async () => {
    const { output, exitCode } = await run([{ id: "0170_a.sql", checksum: "sum", status: "FAILED", error: "canceling statement due to\nlock timeout" }]);
    expect(exitCode).toBe(1);
    expect(output).toContain("FAILED: 0170_a.sql previously failed to apply (canceling statement due to lock timeout)");
    expect(output).toContain("PENDING: 0171_b.sql");
  });

  it("passes when everything is applied", async () => {
    const { output, exitCode } = await run([{ id: "0170_a.sql", checksum: "sum", status: "APPLIED" }, { id: "0171_b.sql", checksum: "sum", status: "APPLIED" }]);
    expect(exitCode).toBeUndefined();
    expect(output).toContain("Migration compatibility check passed");
  });
});
