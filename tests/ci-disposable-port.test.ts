import { describe, expect, it } from "vitest";
import { ciDisposablePortAllowed } from "../scripts/lib/ci-disposable-port";

// Final-gate CI fix (C1): the port-guarded native smokes accept the CI service container's port only
// on GitHub Actions and only when CI_PG_PORT names exactly that port.
describe("ciDisposablePortAllowed", () => {
  const gha = { CI: "true", GITHUB_ACTIONS: "true" };

  it("relaxes nothing when CI_PG_PORT is unset or empty", () => {
    expect(ciDisposablePortAllowed(5433, gha)).toBe(false);
    expect(ciDisposablePortAllowed(5433, { ...gha, CI_PG_PORT: "" })).toBe(false);
  });

  it("allows exactly the declared port on GitHub Actions", () => {
    expect(ciDisposablePortAllowed(5433, { ...gha, CI_PG_PORT: "5433" })).toBe(true);
  });

  it("refuses a declared port that is not the admin URL's port", () => {
    expect(() => ciDisposablePortAllowed(5432, { ...gha, CI_PG_PORT: "5433" })).toThrow(/must equal/);
  });

  it("refuses CI_PG_PORT outside GitHub Actions (a developer machine, another CI)", () => {
    expect(() => ciDisposablePortAllowed(5432, { CI_PG_PORT: "5432" })).toThrow(/only on GitHub Actions/);
    expect(() => ciDisposablePortAllowed(5432, { CI: "true", CI_PG_PORT: "5432" })).toThrow(/only on GitHub Actions/);
    expect(() => ciDisposablePortAllowed(5432, { GITHUB_ACTIONS: "true", CI_PG_PORT: "5432" })).toThrow(/only on GitHub Actions/);
  });

  it("refuses anything that is not a port number", () => {
    for (const bad of ["abc", "0", "5432 ", "99999", "-1", "05432"]) expect(() => ciDisposablePortAllowed(5432, { ...gha, CI_PG_PORT: bad })).toThrow(/port number/);
  });
});
