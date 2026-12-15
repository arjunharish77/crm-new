import { EventEmitter } from "events";
import { describe, expect, it } from "vitest";
import { createShutdown } from "../../apps/communications/src/shutdown";
import { silentLog } from "./helpers";

// Communications P1 Task P1-1.2: graceful drain.
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => (resolve = r));
  return { promise, resolve };
}

describe("graceful shutdown", () => {
  it("stops intake immediately, waits for in-flight work, then closes in reverse order", async () => {
    const order: string[] = [];
    const shutdown = createShutdown({ drainTimeoutMs: 2_000, log: silentLog().log });
    let claiming = true;
    shutdown.onStopIntake("claims", () => {
      claiming = false;
      order.push("stop-claims");
    });
    shutdown.onClose("db", () => void order.push("close-db"));
    shutdown.onClose("server", () => void order.push("close-server"));
    const send = deferred();
    shutdown.track(send.promise.then(() => void order.push("send-settled")));

    const started = Date.now();
    const result = shutdown.shutdown("SIGTERM");
    expect(shutdown.isDraining()).toBe(true);
    await Promise.resolve();
    expect(claiming).toBe(false);
    setTimeout(() => send.resolve(), 30);
    expect(await result).toEqual({ drained: true, abandoned: 0 });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(order).toEqual(["stop-claims", "send-settled", "close-server", "close-db"]);
  });

  it("leaves work still running at the timeout for lease expiry and invents no outcome", async () => {
    const { log, lines } = silentLog();
    const shutdown = createShutdown({ drainTimeoutMs: 50, log });
    let outcomeRecorded = false;
    const stuck = new Promise<void>(() => undefined).then(() => {
      outcomeRecorded = true;
    });
    shutdown.track(stuck);
    const closed: string[] = [];
    shutdown.onClose("db", () => void closed.push("db"));
    expect(await shutdown.shutdown("SIGTERM")).toEqual({ drained: false, abandoned: 1 });
    expect(outcomeRecorded).toBe(false);
    expect(closed).toEqual(["db"]);
    expect(lines.some(line => line.includes("drain_timeout"))).toBe(true);
  });

  it("a second shutdown call returns the same drain; signals exit 0 when drained", async () => {
    const shutdown = createShutdown({ drainTimeoutMs: 100, log: silentLog().log });
    expect(shutdown.shutdown("a")).toBe(shutdown.shutdown("b"));

    const other = createShutdown({ drainTimeoutMs: 100, log: silentLog().log });
    const proc = new EventEmitter();
    const exits: number[] = [];
    other.installSignalHandlers(proc as unknown as NodeJS.Process, code => void exits.push(code));
    proc.emit("SIGTERM");
    await other.shutdown("again");
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(exits).toEqual([0]);
    proc.emit("SIGTERM");
    expect(exits).toEqual([0, 1]);
  });

  it("tracks in-flight count and does not let a failing closer stop the others", async () => {
    const shutdown = createShutdown({ drainTimeoutMs: 100, log: silentLog().log });
    const work = deferred();
    shutdown.track(work.promise);
    expect(shutdown.inFlight()).toBe(1);
    work.resolve();
    await work.promise;
    await Promise.resolve();
    expect(shutdown.inFlight()).toBe(0);
    const closed: string[] = [];
    shutdown.onClose("ok", () => void closed.push("ok"));
    shutdown.onClose("bad", () => {
      throw new Error("x");
    });
    await shutdown.shutdown("SIGTERM");
    expect(closed).toEqual(["ok"]);
  });
});
