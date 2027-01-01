import { readFileSync } from "fs";
import { describe, expect, it } from "vitest";

// Communications P1 Task P1-1.7 + owner decisions 2026-12-13: static review of the Compose services,
// secrets, networks and the Dockerfile target (Docker is not available in the local shell).
// js-yaml is already installed (a dev dependency of eslint); this test only reads the file.
const yaml = require("js-yaml") as { load(text: string): any };
const composeText = readFileSync("deploy/vps/docker-compose.yml", "utf8");
const compose = yaml.load(composeText);
const services = compose.services as Record<string, any>;
const sender = services["communications-sender"];
const events = services["communications-events"];
const provisioner = services["communications-provisioner"];
const redis = services["comm-redis"];
const COMM = ["communications-sender", "communications-events", "communications-provisioner", "comm-redis"];

const secretNames = (service: any) => (service.secrets ?? []).map((entry: any) => (typeof entry === "string" ? entry : entry.source)).sort();
const envFiles = (service: any) => (service.env_file ?? []).map((entry: any) => (typeof entry === "string" ? entry : entry.path));

describe("compose: communications services", () => {
  it("exist only behind the `comm` profile, so `up -d` and deploy.sh never start them", () => {
    for (const name of COMM) expect(services[name].profiles, name).toEqual(["comm"]);
    expect(readFileSync("deploy/vps/scripts/deploy.sh", "utf8")).not.toMatch(/communications|comm-redis/);
  });

  it("run one image (Dockerfile target communications) as uid 10010, hardened, with no published port", () => {
    for (const service of [sender, events, provisioner]) {
      expect(service.image).toBe("${COMM_IMAGE:-unnatify-comm}:${COMM_VERSION:-local}");
      expect(service.build).toMatchObject({ context: "../..", dockerfile: "Dockerfile", target: "communications" });
      expect(service.user).toBe("10010:10010");
      expect(service.read_only).toBe(true);
      expect(service.cap_drop).toEqual(["ALL"]);
      expect(service.security_opt).toEqual(["no-new-privileges:true"]);
      expect(service.ports).toBeUndefined();
      expect(service.expose).toEqual(["8080"]);
      expect(service.stop_grace_period).toBe("60s");
      expect(service.healthcheck.test.join(" ")).toContain("/livez");
    }
    expect([sender.environment.COMM_ROLE, events.environment.COMM_ROLE, provisioner.environment.COMM_ROLE]).toEqual(["sender", "events", "provisioner"]);
  });

  it("P2: the provisioner copies the sender's hardening exactly (tmpfs, limits, restart, init, healthcheck)", () => {
    for (const key of ["image", "build", "restart", "init", "user", "read_only", "tmpfs", "cap_drop", "security_opt", "env_file", "expose", "mem_limit", "cpus", "stop_grace_period", "healthcheck"]) {
      expect(provisioner[key], key).toEqual(sender[key]);
    }
    expect(provisioner.environment).toEqual({ COMM_ROLE: "provisioner", PORT: "8080", COMM_SECRETS_DIR: "/run/secrets", CRM_INTERNAL_BASE_URL: "http://web:3000" });
    expect(provisioner.ports).toBeUndefined();
    expect(provisioner.volumes).toBeUndefined();
  });

  it("P2: the provisioner has no depends_on (never on the sender, events, postgres or comm-redis)", () => {
    expect(provisioner.depends_on).toBeUndefined();
    for (const service of [sender, events]) expect(Object.keys(service.depends_on)).not.toContain("communications-provisioner");
  });

  it("never get the CRM's .env or any AWS credential variable", () => {
    for (const service of [sender, events, provisioner]) {
      expect(envFiles(service)).toEqual([".env.communications"]);
      for (const key of Object.keys(service.environment)) expect(key).not.toMatch(/^AWS_/);
    }
  });

  it("each container mounts only its own secret files", () => {
    // P2 WP-F: the sender also mounts the optional tenant-business send key (approval A3).
    expect(secretNames(sender)).toEqual(["comm_aws_sender_tenant", "comm_aws_ses_sender", "comm_database_url", "comm_redis_url", "comm_signing_keys"]);
    expect(secretNames(events)).toEqual(["comm_aws_sqs_events", "comm_database_url", "comm_redis_url"]);
    expect(secretNames(provisioner)).toEqual(["comm_aws_provisioner", "comm_signing_keys"]);
    // Only the provisioner mounts its key.
    for (const [name, service] of Object.entries(services)) {
      if (name !== "communications-provisioner") expect(secretNames(service), name).not.toContain("comm_aws_provisioner");
      // Only the sender mounts the tenant send key; never events, the provisioner or the CRM.
      if (name !== "communications-sender") expect(secretNames(service), name).not.toContain("comm_aws_sender_tenant");
    }
    expect(secretNames(redis)).toEqual(["comm_redis_password"]);
    for (const [name, service] of Object.entries(services)) {
      const mounted = secretNames(service);
      if (!COMM.includes(name)) expect(mounted.filter((s: string) => s.startsWith("comm_")), name).toEqual([]);
      if (COMM.includes(name)) expect(mounted.filter((s: string) => s.startsWith("crm_")), name).toEqual([]);
    }
  });

  it("secret host files are opt-in (/dev/null when unset), like the CRM keyring", () => {
    const expected: Record<string, string> = {
      comm_aws_ses_sender: "COMM_AWS_SES_SENDER_HOST_FILE",
      comm_aws_sqs_events: "COMM_AWS_SQS_EVENTS_HOST_FILE",
      comm_aws_provisioner: "COMM_AWS_PROVISIONER_HOST_FILE",
      comm_aws_sender_tenant: "COMM_AWS_SENDER_TENANT_HOST_FILE",
      comm_database_url: "COMM_DATABASE_URL_HOST_FILE",
      comm_redis_url: "COMM_REDIS_URL_HOST_FILE",
      comm_signing_keys: "COMM_SIGNING_KEYS_HOST_FILE",
      comm_redis_password: "COMM_REDIS_PASSWORD_HOST_FILE",
    };
    for (const [secret, variable] of Object.entries(expected)) {
      expect(compose.secrets[secret]).toEqual({ file: `\${${variable}:-/dev/null}` });
    }
  });

  it("events does not depend on the sender (it runs while sending is stopped) and vice versa", () => {
    expect(Object.keys(events.depends_on).sort()).toEqual(["comm-redis", "postgres"]);
    expect(Object.keys(sender.depends_on).sort()).toEqual(["comm-redis", "postgres"]);
  });

  it("networks: never edge or the CRM Redis; only the sender and web share comm-net; comm networks are internal", () => {
    expect(sender.networks).toEqual(["data-pg", "comm-redis-net", "comm-net", "comm-egress"]);
    expect(events.networks).toEqual(["data-pg", "comm-redis-net", "comm-egress"]);
    expect(provisioner.networks).toEqual(["comm-net", "comm-egress"]);
    expect(redis.networks).toEqual(["comm-redis-net"]);
    expect(compose.networks["comm-redis-net"]).toEqual({ internal: true });
    expect(compose.networks["comm-net"]).toEqual({ internal: true });
    for (const [name, service] of Object.entries(services)) {
      if (!COMM.includes(name)) expect(service.networks ?? [], name).not.toContain("comm-redis-net");
    }
    // WP-3: web joins comm-net (the sender and, P2, the provisioner call its signed internal API);
    // nothing else of the CRM does.
    expect(services.web.networks).toContain("comm-net");
    for (const [name, service] of Object.entries(services)) {
      if (!["web", "communications-sender", "communications-provisioner"].includes(name)) expect(service.networks ?? [], name).not.toContain("comm-net");
    }
  });

  it("AWS egress goes through the dedicated, non-internal comm-egress network shared only by the comm runtime containers", () => {
    expect(compose.networks).toHaveProperty("comm-egress");
    expect(compose.networks["comm-egress"]?.internal).not.toBe(true);
    for (const [name, service] of Object.entries(services)) {
      const onEgress = (service.networks ?? []).includes("comm-egress");
      expect(onEgress, name).toBe(["communications-sender", "communications-events", "communications-provisioner"].includes(name));
    }
    expect(redis.networks).not.toContain("comm-egress");
  });
});

describe("compose: comm-redis", () => {
  const script = redis.command.join("\n");

  it("is a separate Redis with AOF, maxmemory and noeviction, password from its own file", () => {
    expect(redis.image).toBe("redis:7.4.9-alpine"); // pinned 22 Dec 2026 (phase B B2-2)
    expect(script).toContain("--maxmemory-policy noeviction");
    expect(script).toMatch(/--maxmemory \d+mb/);
    expect(script).toContain("--appendonly yes");
    expect(script).toContain("redis-server -");
    expect(script).toContain('requirepass $$(cat "$$f")');
    expect(script).toContain("/run/secrets/comm_redis_password");
    expect(script).toMatch(/if \[ ! -s "\$\$f" \]; then .* exit 1; fi/);
    expect(redis.volumes).toEqual(["comm-redis-data:/data"]);
    expect(compose.volumes).toHaveProperty("comm-redis-data");
  });

  it("never uses the CRM Redis password and never puts its password on a command line", () => {
    expect(JSON.stringify(redis)).not.toContain("REDIS_PASSWORD");
    expect(script).not.toMatch(/--requirepass/);
    expect(redis.healthcheck.test.join(" ")).toContain("REDISCLI_AUTH");
  });
});

describe("Dockerfile: communications target", () => {
  const dockerfile = readFileSync("Dockerfile", "utf8");
  const stages = [...dockerfile.matchAll(/^FROM\s+\S+\s+AS\s+(\S+)/gm)].map(m => m[1]);
  const commStage = dockerfile.slice(dockerfile.indexOf("AS communications"), dockerfile.indexOf("AS runner"));

  it("exists, and runner stays the last (default) stage", () => {
    expect(stages).toContain("communications");
    expect(stages[stages.length - 1]).toBe("runner");
  });

  it("uses uid/gid 10010, not the CRM's 1001, and runs the service with tsx", () => {
    expect(commStage).toContain("groupadd --gid 10010 comm");
    expect(commStage).toContain("useradd --uid 10010 --gid 10010");
    expect(commStage).toContain("USER 10010:10010");
    expect(commStage).not.toMatch(/\b1001\b/);
    expect(commStage).toContain('"apps/communications/src/main.ts"');
    expect(commStage).not.toMatch(/COPY[^\n]*\bsrc\b[^\n]*\.\/src/);
    expect(commStage).not.toContain("npm run build");
  });

  it("Caddy has no route to the communications containers", () => {
    // The CRM's own addresses under /api/communications are in the list of upload addresses; nothing else may name them.
    const caddy = readFileSync("deploy/vps/caddy/Caddyfile", "utf8");
    expect(caddy.replaceAll("/api/communications/", "/api/…/")).not.toMatch(/communications|comm-redis/);
    const targets = [...caddy.matchAll(/^\s*reverse_proxy (?:\/\S+ )?(\S+)/gm)].map((match) => match[1]);
    expect(targets).toEqual(["voice-bot:8765", "web:3000", "unnatividya-web:3100"]);
  });
});
