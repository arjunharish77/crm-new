import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createAccountPauseWatch, type PausableAdapter } from "../../../apps/communications/src/ses/pause-watch";
import { isSesAccountPauseCode, sesPausedHoldSeconds, SES_ACCOUNT_PAUSE_HOLD_SECONDS, SES_CONFIGURATION_HOLD_SECONDS } from "../../../apps/communications/src/ses/errors";

// WP-3P finding F7 (docs/communications-p3/reports/WP-3P-FIXES-REPORT.md): after an SES account pause the sender
// resumes by itself when GetAccount reports SendingEnabled again, without a restart; held messages come back
// after a short hold. The native proof is scripts/comm-load-e2e.ts phase 3 (no sender restart after the pause).

const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

function adapter(name: string, reason: string | null) {
  let paused = reason;
  const a: PausableAdapter & { latch(code: string): void } = {
    name,
    pausedReason: () => paused,
    resume: vi.fn(() => { paused = null; }),
    latch: (code: string) => { paused = code; },
  };
  return a;
}

function quota(initial: { unavailable?: string | null } = {}) {
  const listeners: Array<(reading: { sendingEnabled?: boolean }) => void | Promise<void>> = [];
  let unavailable = initial.unavailable ?? null;
  let nextReading: { sendingEnabled?: boolean } = { sendingEnabled: false };
  const q = {
    refresh: vi.fn(async () => {
      unavailable = nextReading.sendingEnabled === false ? "SENDING_DISABLED" : null;
      for (const listener of listeners) await listener(nextReading);
      return true;
    }),
    unavailableReason: () => unavailable,
    onReading: (listener: (reading: { sendingEnabled?: boolean }) => void | Promise<void>) => { listeners.push(listener); },
    set: (reading: { sendingEnabled?: boolean }) => { nextReading = reading; },
  };
  return q;
}

describe("WP-3P F7: account-pause watch", () => {
  it("probes GetAccount only while an account pause is latched or sending is disabled", async () => {
    const q = quota();
    const platform = adapter("platform", null);
    const watch = createAccountPauseWatch({ quota: q, adapters: [platform, null], log });
    await watch.tick();
    expect(q.refresh).not.toHaveBeenCalled();
    platform.latch("SES_SENDING_PAUSED");
    await watch.tick();
    expect(q.refresh).toHaveBeenCalledTimes(1);
    expect(watch.latched()).toEqual(["platform"]);
  });

  it("resumes both adapters (no restart) once a reading says SendingEnabled = true", async () => {
    const q = quota();
    const platform = adapter("platform", "SES_SENDING_PAUSED");
    const tenant = adapter("tenant", "SES_ACCOUNT_SUSPENDED");
    const watch = createAccountPauseWatch({ quota: q, adapters: [platform, tenant], log, now: () => 1_000 });
    q.set({ sendingEnabled: false });
    await watch.tick();
    expect(platform.resume).not.toHaveBeenCalled();
    q.set({ sendingEnabled: true });
    await watch.tick();
    expect(platform.resume).toHaveBeenCalledOnce();
    expect(tenant.resume).toHaveBeenCalledOnce();
    expect(watch.latched()).toEqual([]);
    // Nothing latched and sending enabled: no more probes.
    await watch.tick();
    expect(q.refresh).toHaveBeenCalledTimes(2);
  });

  it("also recovers when the service started while the account was paused (SENDING_DISABLED, nothing latched)", async () => {
    const q = quota({ unavailable: "SENDING_DISABLED" });
    const watch = createAccountPauseWatch({ quota: q, adapters: [adapter("platform", null)], log });
    q.set({ sendingEnabled: true });
    await watch.tick();
    expect(q.refresh).toHaveBeenCalledOnce();
    expect(q.unavailableReason()).toBeNull();
  });

  it("never clears a CONFIGURATION latch (an operator fixes and restarts)", async () => {
    const q = quota();
    const platform = adapter("platform", "SES_ACCESS_DENIED");
    const watch = createAccountPauseWatch({ quota: q, adapters: [platform], log });
    q.set({ sendingEnabled: true });
    await watch.tick();
    expect(q.refresh).not.toHaveBeenCalled();
    await q.refresh();
    expect(platform.resume).not.toHaveBeenCalled();
    expect(platform.pausedReason()).toBe("SES_ACCESS_DENIED");
  });

  it("backs off when SES keeps refusing right after an automatic resume (10 s, 20 s, ... at most 5 min)", async () => {
    let t = 0;
    const q = quota();
    const platform = adapter("platform", "SES_SENDING_PAUSED");
    const watch = createAccountPauseWatch({ quota: q, adapters: [platform], log, now: () => t });
    q.set({ sendingEnabled: true });
    await watch.tick(); // resume #1 at t=0, next allowed at 10 s
    expect(platform.resume).toHaveBeenCalledTimes(1);
    platform.latch("SES_SENDING_PAUSED");
    t = 5_000;
    await watch.tick();
    expect(platform.resume).toHaveBeenCalledTimes(1); // inside the 10 s back-off
    t = 10_000;
    await watch.tick(); // resume #2 (a relatch): next allowed 20 s later
    expect(platform.resume).toHaveBeenCalledTimes(2);
    platform.latch("SES_SENDING_PAUSED");
    t = 25_000;
    await watch.tick();
    expect(platform.resume).toHaveBeenCalledTimes(2);
    t = 30_000;
    await watch.tick();
    expect(platform.resume).toHaveBeenCalledTimes(3);
  });

  it("holds: an account pause 20 s, a configuration latch 300 s", () => {
    expect(SES_ACCOUNT_PAUSE_HOLD_SECONDS).toBe(20);
    expect(sesPausedHoldSeconds("SES_SENDING_PAUSED")).toBe(20);
    expect(sesPausedHoldSeconds("SES_ACCOUNT_SUSPENDED")).toBe(20);
    expect(sesPausedHoldSeconds("SES_ACCESS_DENIED")).toBe(SES_CONFIGURATION_HOLD_SECONDS);
    expect(sesPausedHoldSeconds(null)).toBe(SES_CONFIGURATION_HOLD_SECONDS);
    expect(isSesAccountPauseCode("SES_SERVICE_ERROR")).toBe(false);
  });

  it("is wired into the sender: platform and tenant adapters, started with the dispatcher, stopped on drain", () => {
    const source = readFileSync(join(__dirname, "../../../apps/communications/src/sender-dispatch.ts"), "utf8");
    expect(source).toContain("createAccountPauseWatch({");
    expect(source).toMatch(/name: "platform", pausedReason: \(\) => ses\.adapter\.pausedReason\(\), resume: \(\) => ses\.adapter\.resume\(\)/);
    expect(source).toMatch(/name: "tenant", pausedReason: \(\) => options\.tenantSes!\.pausedReason\(\)/);
    expect(source).toContain("pauseWatch.start();");
    expect(source).toContain("pauseWatch.stop();");
  });
});
