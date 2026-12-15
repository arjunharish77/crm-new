import { readFileSync } from "fs";
import { describe, expect, it } from "vitest";

// Communications P1 WP-3: static review of the Compose changes for the signed internal API (Docker
// isn't available locally). js-yaml is already installed (a dev dependency of eslint).
const yaml = require("js-yaml") as { load(text: string): any };
const compose = yaml.load(readFileSync("deploy/vps/docker-compose.yml", "utf8"));
const services = compose.services as Record<string, any>;
const secretNames = (service: any) => (service.secrets ?? []).map((entry: any) => (typeof entry === "string" ? entry : entry.source));

describe("compose: the CRM side of the signed internal API", () => {
  it("web joins comm-net and gets the CRM copy of the signing keys as an opt-in secret file", () => {
    expect(services.web.networks).toContain("comm-net");
    expect(secretNames(services.web)).toContain("crm_comm_signing_keys");
    expect(services.web.environment.COMM_SIGNING_KEYS_FILE).toBe("${CRM_COMM_SIGNING_KEYS_HOST_FILE:+/run/secrets/crm_comm_signing_keys}");
    expect(compose.secrets.crm_comm_signing_keys).toEqual({ file: "${CRM_COMM_SIGNING_KEYS_HOST_FILE:-/dev/null}" });
  });

  it("only web mounts it: not the worker (it verifies nothing), not the communications containers", () => {
    for (const [name, service] of Object.entries(services)) {
      if (name === "web") continue;
      expect(secretNames(service), name).not.toContain("crm_comm_signing_keys");
      expect(Object.keys(service.environment ?? {}), name).not.toContain("COMM_SIGNING_KEYS_FILE");
    }
    expect(services.worker.networks).not.toContain("comm-net");
  });

  it("the flag is never forced on by Compose (it comes from .env, default off)", () => {
    expect(JSON.stringify(services.web.environment)).not.toContain("COMM_INTERNAL_API_ENABLED");
  });

  it("the settings are documented in deploy/vps/.env.example and .env.example", () => {
    const vps = readFileSync("deploy/vps/.env.example", "utf8");
    for (const name of ["COMM_INTERNAL_API_ENABLED", "CRM_COMM_SIGNING_KEYS_HOST_FILE", "COMM_SIGNING_KEYS_FILE"]) expect(vps).toMatch(new RegExp(`^# ${name}=`, "m"));
    const root = readFileSync(".env.example", "utf8");
    for (const name of ["COMM_INTERNAL_API_ENABLED", "COMM_SIGNING_KEYS_FILE"]) expect(root).toMatch(new RegExp(`^# ${name}=`, "m"));
  });
});
