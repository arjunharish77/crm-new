// Final-gate CI fix (C1): the native smokes that build and harden their own databases only accept a
// disposable PostgreSQL on their own port range (for example 55560-55569), so they can never reach a
// developer's database by accident. GitHub Actions runs them against a throwaway service container on
// one fixed port instead. This lets that one port through, and only when all of these hold:
//   - CI_PG_PORT is set explicitly (nothing relaxes when it is unset);
//   - the process runs on GitHub Actions (CI=true and GITHUB_ACTIONS=true, both set by the runner);
//   - CI_PG_PORT is exactly the admin URL's port (the URL's loopback and superuser checks still apply).
// A CI_PG_PORT set anywhere else is refused loudly rather than ignored.

/** True when `port` is the CI service container's port, as CI_PG_PORT declares it on GitHub Actions. */
export function ciDisposablePortAllowed(port: number, env: Record<string, string | undefined> = process.env): boolean {
  const declared = env.CI_PG_PORT;
  if (declared === undefined || declared === "") return false;
  if (env.CI !== "true" || env.GITHUB_ACTIONS !== "true") {
    throw new Error("CI_PG_PORT is honoured only on GitHub Actions (CI=true and GITHUB_ACTIONS=true). Unset it and use the script's own disposable port range.");
  }
  if (!/^[1-9][0-9]{1,4}$/.test(declared) || Number(declared) > 65535) throw new Error("CI_PG_PORT must be a port number.");
  if (Number(declared) !== port) throw new Error(`CI_PG_PORT (${declared}) must equal the port of LOCAL_POSTGRES_ADMIN_URL (${port}).`);
  return true;
}
