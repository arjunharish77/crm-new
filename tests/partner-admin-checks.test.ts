import { readFileSync } from "node:fs";
import { execSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "..");

describe("admin rule has one definition", () => {
  it("no source file outside tenant-admin.ts checks modules.admin === full directly", () => {
    const out = execSync(`/usr/bin/grep -rnE "admin === ['\\"]full['\\"]" src || true`, { cwd: root }).toString();
    const hits = out.split("\n").filter((l) => l && !l.includes("src/lib/tenant-admin.ts") && !l.trim().split(":").slice(2).join(":").trim().startsWith("//"));
    expect(hits).toEqual([]);
  });

  it("SQL lookups for admins exclude partner roles", () => {
    for (const f of ["src/lib/server/voice-providers.ts", "src/lib/server/voice-bot-calls.ts"]) {
      const src = readFileSync(path.join(root, f), "utf8");
      expect(src, f).toContain("TENANT_ADMIN_ROLE_SQL");
      expect(src, f).not.toMatch(/->> 'admin' = 'full'/);
    }
  });
});
