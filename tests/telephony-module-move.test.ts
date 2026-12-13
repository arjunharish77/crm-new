import { describe, expect, it } from "vitest";
import * as crm from "@/lib/server/crm";
import * as settings from "@/lib/server/telephony-settings";
import * as clickToCall from "@/lib/server/telephony-click-to-call";

describe("telephony functions live in their own modules", () => {
  it("crm.ts re-exports the same functions", () => {
    for (const name of ["getTelephonySettingsForTenant", "saveTelephonySettingsForTenant", "listTelephonyCallLogsForTenant", "createTelephonyCallLogForTenant", "getAgentPopupContextForTenant"] as const) {
      expect(crm[name]).toBe(settings[name]);
    }
    expect(crm.buildClickToCallPayloadForTenant).toBe(clickToCall.buildClickToCallPayloadForTenant);
  });
});
