import { loadConfig } from "./config";
import { CommConfigError } from "./errors";
import { createLogger } from "./log";
import { startService } from "./service";

// Entry point for every container (one image): COMM_ROLE=sender|events|provisioner selects the role.
// Run: node_modules/.bin/tsx --tsconfig apps/communications/tsconfig.json apps/communications/src/main.ts
// A configuration error exits with 78 (EX_CONFIG) and prints the code and setting name only.

async function main() {
  let config;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    const code = error instanceof CommConfigError ? error.code : "CONFIG_FAILED";
    const setting = error instanceof CommConfigError ? error.setting : undefined;
    process.stderr.write(`${JSON.stringify({ ts: new Date().toISOString(), level: "error", msg: "config_refused", service: "communications", code, setting })}\n`);
    process.exit(78);
  }
  const log = createLogger({ level: config.logLevel, base: { service: "communications", role: config.role } });
  process.on("unhandledRejection", error => log.error("unhandled_rejection", { err: error }));
  const service = await startService(config, { log });
  service.shutdown.installSignalHandlers();
}

main().catch(error => {
  process.stderr.write(`${JSON.stringify({ ts: new Date().toISOString(), level: "error", msg: "start_failed", service: "communications", code: (error as NodeJS.ErrnoException)?.code ?? "UNKNOWN" })}\n`);
  process.exit(1);
});
