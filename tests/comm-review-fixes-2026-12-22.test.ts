import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SEND_INTENT_RENDERED_MAX_BYTES, SEND_INTENT_STATUS, renderedEmailBytes } from "@/lib/server/comm-send-intent";
import { COMM_HOLD_ERROR_CODES } from "@/lib/server/comm-operation-support";

// Independent Communications review, 22 Dec 2026 (owner: fix all six). Behaviour is tested next to each
// module (sqs-intake-hold, tenant-pause-scope, pipeline, comm-p2p3-review-fixes, ops-check-script); this file
// covers the CRM-side codes and the wiring that has no cheaper behavioural seam.
const read = (path: string) => readFileSync(path, "utf8");

describe("finding 5: one email per address per request", () => {
  it("a repeated address is refused as DUPLICATE_RECIPIENT (422) with words, keeping the first", () => {
    expect(SEND_INTENT_STATUS.DUPLICATE_RECIPIENT).toBe(422);
    expect(read("src/lib/server/comm-send-intent-http.ts")).toContain('DUPLICATE_RECIPIENT: "This address is already in the list; it gets the email once."');
    const source = read("src/lib/server/comm-send-intent.ts");
    expect(source).toContain("const addressKey = normalizeRecipientForHash(recipient.to)?.hash ?? null;");
    expect(source.indexOf('refused.push({ index, code: "DUPLICATE_RECIPIENT" })')).toBeLessThan(source.indexOf("const eligibility = await evaluateRecipientEligibility"));
  });
});

describe("finding 6: the rendered email's size is checked when the message is created", () => {
  it("counts subject, HTML and text in UTF-8 bytes against 1.5 MB (under the sender's 4 MiB reply cap)", () => {
    expect(renderedEmailBytes({ subject: "Hi", html: "<p>é</p>", text: "é" })).toBe(2 + 9 + 2);
    expect(SEND_INTENT_RENDERED_MAX_BYTES).toBe(1_500_000);
    expect(SEND_INTENT_STATUS.MESSAGE_TOO_LARGE).toBe(422);
    expect(read("src/lib/server/comm-send-intent.ts")).toContain('if (renderedEmailBytes(rendered) > SEND_INTENT_RENDERED_MAX_BYTES) {');
    const client = read("apps/communications/src/crm-client/client.ts");
    expect(client).toContain("const MAX_REPLY_BYTES = 4 * 1024 * 1024;");
    // JSON escaping can at most roughly double the text: still under the reply cap.
    expect(SEND_INTENT_RENDERED_MAX_BYTES * 2).toBeLessThan(4 * 1024 * 1024);
  });
});

describe("finding 3 (CRM side): a storage outage is temporary, not 'payload not available'", () => {
  it("SNAPSHOT_STORAGE_FAILED is re-thrown (a 500: the sender releases the claim), other snapshot errors stay PAYLOAD_NOT_AVAILABLE", () => {
    const source = read("src/lib/server/comm-claims.ts");
    expect(source).toContain('if (error instanceof SnapshotError && error.code !== "SNAPSHOT_STORAGE_FAILED") return commFailure("PAYLOAD_NOT_AVAILABLE");');
  });
  it("claims get a 10 s timeout (they commit leases on the CRM side)", () => {
    expect(read("apps/communications/src/crm-client/operations.ts")).toContain("export const CLAIM_TIMEOUT_MS = 10_000;");
  });
});

describe("finding 2 (CRM side): a paused workspace is a hold code", () => {
  it("SES_TENANT_PAUSED holds without spending the attempt budget", () => {
    expect(COMM_HOLD_ERROR_CODES.has("SES_TENANT_PAUSED")).toBe(true);
  });
});

describe("finding 1: the dead-letter replay runbook exists and is safe", () => {
  it("names both DLQs, the move-task command, the profile and the de-duplication", () => {
    const runbook = read("docs/runbooks/COMM_SES_EVENTS_DLQ.md");
    for (const text of ["unnatify-ses-events-dlq", "unnatify-prod-ses-sns-dlq", "start-message-move-task", "--profile unnatify-production", "de-duplicates"]) expect(runbook).toContain(text);
  });
});
