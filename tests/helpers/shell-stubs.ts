import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

// Phase B shared helper (created in B1-2; B2-4 and B3-2 reuse it).
// A fake VPS folder (deploy/vps with scripts/, .env, .env.backup) plus stub binaries that log
// every call. Scripts are copied in, so they resolve VPS_DIR from their own location as in production.
// Scripts run with /bin/bash, which is bash 3.2 on macOS: the scripts under test must stay 3.2-compatible.
export function fakeVps(scripts: string[], files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "phase-b-vps-"));
  const vps = join(root, "deploy/vps");
  mkdirSync(join(vps, "scripts"), { recursive: true });
  for (const script of scripts) cpSync(script, join(vps, "scripts", script.split("/").pop()!));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(vps, name), body);
  const bin = join(root, "bin");
  mkdirSync(bin);
  const log = join(root, "calls.log");
  writeFileSync(log, "");
  return {
    root, vps, bin, log,
    /** A stub binary on PATH: logs "<name> <args>" to calls.log, then runs `body` (bash). */
    stub(name: string, body = "exit 0") {
      const file = join(bin, name);
      writeFileSync(file, `#!/bin/bash\nprintf '%s\\n' "${name} $*" >> "${log}"\n${body}\n`);
      chmodSync(file, 0o755);
    },
    calls: () => readFileSync(log, "utf8").split("\n").filter(Boolean),
    // Every variable is passed explicitly; nothing is inherited from the developer's shell.
    run(script: string, args: string[], env: Record<string, string> = {}) {
      return spawnSync("/bin/bash", [join(vps, "scripts", script), ...args], {
        env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root, ...env } as unknown as NodeJS.ProcessEnv, // this repo types NODE_ENV as required; children get exactly these
        encoding: "utf8",
      });
    },
  };
}

export type FakeVps = ReturnType<typeof fakeVps>;
