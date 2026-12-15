import { spawnSync } from "child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, describe, expect, it } from "vitest";

// Communications P1 Task P1-1.3: `npm run env:check` also covers the communications service, against
// its own deploy/vps/communications.env.example. Runs the real script in a throwaway tree.
const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));

function tree(commSource: string, commExample: string | null) {
  const root = mkdtempSync(join(tmpdir(), "env-check-"));
  roots.push(root);
  for (const dir of ["scripts", "src", "deploy/vps", "apps/communications/src"]) mkdirSync(join(root, dir), { recursive: true });
  copyFileSync("scripts/check-env-documented.js", join(root, "scripts/check-env-documented.js"));
  writeFileSync(join(root, "scripts/worker.ts"), "");
  writeFileSync(join(root, "src/a.ts"), "export const x = process.env.CRM_SETTING;\n");
  writeFileSync(join(root, "deploy/vps/.env.example"), "CRM_SETTING=1\n");
  writeFileSync(join(root, "apps/communications/src/config.ts"), commSource);
  if (commExample !== null) writeFileSync(join(root, "deploy/vps/communications.env.example"), commExample);
  return spawnSync(process.execPath, [join(root, "scripts/check-env-documented.js")], { encoding: "utf8" });
}

describe("env:check for the communications service", () => {
  it("fails when the service reads an undocumented setting, naming it", () => {
    const result = tree("const a = env.COMM_NEW_SETTING; const b = process.env.COMM_OTHER;\n", "COMM_OTHER=1\n");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("COMM_NEW_SETTING");
    expect(result.stderr).not.toContain("COMM_OTHER (");
  });

  it("passes when documented (set or commented out) and keeps the CRM check", () => {
    const result = tree("const a = env.COMM_NEW_SETTING; const b = env.COMM_OTHER;\n", "# COMM_NEW_SETTING=\nCOMM_OTHER=1\n");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("All 1 settings the code reads are documented in deploy/vps/.env.example.");
    expect(result.stdout).toContain("All 2 settings the communications service reads are documented");
  });

  it("does not count the CRM's .env.example for the service", () => {
    const result = tree("const a = env.CRM_SETTING;\n", "");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("CRM_SETTING");
  });
});
