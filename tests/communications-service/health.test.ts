import { afterEach, describe, expect, it } from "vitest";
import { createHealthServer, createReadiness } from "../../apps/communications/src/health";
import { silentLog } from "./helpers";

// Communications P1 Task P1-1.2: liveness never depends on dependencies; readiness shows them.
const servers: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => server.close()));
});

async function serve(checks: Parameters<typeof createReadiness>[0], live = () => true) {
  const server = createHealthServer({
    port: 0,
    host: "127.0.0.1",
    role: "sender",
    isLive: live,
    readiness: createReadiness(checks, { timeoutMs: 200 }),
    details: () => ({ serviceEnabled: false }),
    log: silentLog().log,
  });
  servers.push(server);
  const port = await server.listen();
  const get = async (path: string, method = "GET") => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method });
    return { status: response.status, body: method === "HEAD" ? null : await response.json(), cache: response.headers.get("cache-control") };
  };
  return { get };
}

describe("health endpoints", () => {
  it("/livez is 200 while a dependency check fails; /readyz is 503 with booleans and codes", async () => {
    const { get } = await serve([
      { name: "db", run: async () => ({ ok: true }) },
      { name: "crm", run: async () => ({ ok: false, code: "CRM_UNREACHABLE" }) },
    ]);
    expect(await get("/livez")).toMatchObject({ status: 200, body: { live: true, role: "sender" } });
    const ready = await get("/readyz");
    expect(ready.status).toBe(503);
    expect(ready.body).toMatchObject({ ready: false, checks: { db: true, crm: false }, codes: { crm: "CRM_UNREACHABLE" }, role: "sender", serviceEnabled: false });
    expect(ready.cache).toBe("no-store");
  });

  it("/readyz is 200 when every check passes", async () => {
    const { get } = await serve([{ name: "db", run: () => ({ ok: true }) }]);
    expect(await get("/readyz")).toMatchObject({ status: 200, body: { ready: true, checks: { db: true }, codes: {} } });
  });

  it("a hanging or throwing check fails closed with a code", async () => {
    const { get } = await serve([
      { name: "slow", run: () => new Promise(() => undefined) },
      { name: "boom", run: () => { throw new Error("secret detail"); } },
    ]);
    const ready = await get("/readyz");
    expect(ready.status).toBe(503);
    expect(ready.body.codes).toEqual({ slow: "CHECK_TIMEOUT", boom: "CHECK_FAILED" });
    expect(JSON.stringify(ready.body)).not.toContain("secret detail");
  });

  it("a dead event loop shows on /livez; other paths and methods are refused", async () => {
    const { get } = await serve([], () => false);
    expect((await get("/livez")).status).toBe(503);
    expect((await get("/nope")).status).toBe(404);
    expect((await get("/readyz", "POST")).status).toBe(405);
    expect((await get("/livez", "HEAD")).status).toBe(503);
  });
});
