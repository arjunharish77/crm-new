import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { buildDnsRecords, recordStatus, type DnsAdvisory } from "@/lib/communication-domains/records";
import { DnsRecordsList } from "@/components/communications/domains/dns-records-list";
import { DomainDetail } from "@/components/communications/domains/domain-detail";
import { AddDomainForm } from "@/components/communications/domains/add-domain-form";
import { PlatformDomainList } from "@/components/communications/domains/platform-domain-list";
import type { DomainDetailView } from "@/components/communications/domains/types";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

// P2 domain setup (p2-1 task 1.8): the wizard and the Super Admin list render each status, hint and
// the copy controls; long names wrap instead of scrolling sideways.
const tokens = ["tok1".padEnd(32, "a"), "tok2".padEnd(32, "b"), "tok3".padEnd(32, "c")];
const baseRecords = buildDnsRecords({ domain: "acme.com", mailFromDomain: "bounce.acme.com", dkimTokens: tokens, dkimSigningHostedZone: "dkim.amazonses.com" });

function detail(overrides: Partial<DomainDetailView> = {}, advisory: DnsAdvisory | null = null, ses: { dkimStatus?: string; mailFromStatus?: string } = {}): DomainDetailView {
  return {
    id: "d1", domain: "acme.com", displayDomain: "acme.com", mailFromDomain: "bounce.acme.com", state: "AWAITING_DNS", dkimStatus: ses.dkimStatus ?? "PENDING", mailFromStatus: ses.mailFromStatus ?? "PENDING",
    verifiedAt: null, lastCheckedAt: null, nextCheckAt: "2026-12-13T10:05:00Z", driftCodes: [], createdAt: null, sendingAvailable: false,
    recordsReady: true, records: baseRecords.map(record => ({ ...record, status: recordStatus(record, ses, advisory) })), advisory, advisoryAt: null, lastErrorCode: null,
    verificationStartedAt: null, removalRequestedAt: null, history: [], ...overrides,
  };
}
const render = (element: ReturnType<typeof createElement>) => renderToStaticMarkup(element);

describe("DNS records list", () => {
  it("shows every record with labelled copy buttons for host and value, and keyboard-reachable buttons", () => {
    const html = render(createElement(DnsRecordsList, { domain: "acme.com", records: detail().records, advisory: null }));
    expect(html.match(/data-record="/g)).toHaveLength(5);
    expect(html).toContain('aria-label="Copy host for DKIM record 1"');
    expect(html).toContain('aria-label="Copy value for DKIM record 3"');
    expect(html).toContain('aria-label="Copy priority for Bounce MX record"');
    expect(html).toContain('aria-label="Copy value for Bounce SPF record"');
    expect(html).toContain(`${tokens[0]}._domainkey`);
    expect(html).toContain("feedback-smtp.ap-south-1.amazonses.com");
    expect(html).toContain("v=spf1 include:amazonses.com ~all");
    expect(html).toContain("Don&#x27;t change your existing MX, SPF or DMARC records.");
    expect((html.match(/<button/g) ?? []).length).toBeGreaterThanOrEqual(11);
    expect(html).toContain("break-all");
  });

  it("shows each record status: confirmed, found, different, not found, not checked", () => {
    const advisory: DnsAdvisory = { checkedAt: "", dmarc: null, hints: [], records: [{ key: "dkim-1", status: "FOUND" }, { key: "dkim-2", status: "DIFFERENT" }, { key: "dkim-3", status: "NOT_FOUND" }] };
    const html = render(createElement(DnsRecordsList, { domain: "acme.com", records: detail({}, advisory).records, advisory }));
    for (const label of ["Found in DNS", "Different value found", "Not found in DNS", "Not checked yet"]) expect(html).toContain(label);
    const confirmed = render(createElement(DnsRecordsList, { domain: "acme.com", records: detail({}, null, { dkimStatus: "SUCCESS", mailFromStatus: "SUCCESS" }).records, advisory: null }));
    expect(confirmed.match(/>Confirmed</g)).toHaveLength(5);
    expect(confirmed).not.toContain("SES");
  });

  it("renders each remediation hint and the DMARC explanation", () => {
    const advisory: DnsAdvisory = { checkedAt: "", records: [], hints: ["DKIM_DOUBLED_SUFFIX", "DKIM_FLATTENED_OR_PROXIED", "MAIL_FROM_SECOND_SPF", "MAIL_FROM_MX_CONFLICT", "MAIL_FROM_SPF_CONFLICT", "DNS_LOOKUP_FAILED"], dmarc: { found: true, policy: "reject", aspf: "s", adkim: null } };
    const html = render(createElement(DnsRecordsList, { domain: "acme.com", records: detail().records, advisory }));
    expect(html.match(/data-hint="/g)).toHaveLength(6);
    expect(html).toContain("written twice");
    expect(html).toContain("DNS only");
    expect(html).toContain("another bounce prefix");
    expect(html).toContain("p=reject");
  });
});

describe("domain detail", () => {
  it.each([
    ["REQUESTED", "Setting up"], ["AWAITING_DNS", "Waiting for DNS"], ["VERIFIED", "Verified"], ["VERIFICATION_TIMED_OUT", "Verification timed out"],
    ["FAILED", "Setup failed"], ["REVIEW_REQUIRED", "Needs review"], ["DRIFTED", "Records changed"], ["REMOVAL_REQUESTED", "Removal requested"],
  ])("%s shows %s", (state, label) => {
    const html = render(createElement(DomainDetail, { domain: detail({ state, recordsReady: state !== "REQUESTED", records: state === "REQUESTED" ? [] : detail().records }), onCheck: () => undefined, onRequestRemoval: () => undefined }));
    expect(html).toContain(label);
    expect(html).toContain(`data-domain-state="${state}"`);
  });

  it("verified points at the next step (add a sender), with no stale 'not available' copy or vendor name", () => {
    const html = render(createElement(DomainDetail, { domain: detail({ state: "VERIFIED", verifiedAt: "2026-12-13T10:00:00Z" }) }));
    expect(html).toContain("Verified. Next: add a sender on this domain.");
    expect(html).toContain('href="/dashboard/settings/messaging/email?section=senders"');
    expect(html).toContain("data-sending-note");
    expect(html).not.toMatch(/not available yet|Amazon|\bSES\b/);
  });

  it("Check now is disabled until the records exist, and removal is hidden once requested", () => {
    const setup = render(createElement(DomainDetail, { domain: detail({ state: "REQUESTED", recordsReady: false, records: [] }), onCheck: () => undefined, onRequestRemoval: () => undefined }));
    expect(setup).toMatch(/<button[^>]*disabled=""[^>]*>.*Check now/);
    expect(setup).toContain("will appear here");
    const removed = render(createElement(DomainDetail, { domain: detail({ state: "REMOVAL_REQUESTED" }), onCheck: () => undefined, onRequestRemoval: () => undefined }));
    expect(removed).not.toContain("Request removal</button>");
  });

  it("a failed setup offers Retry setup instead of Check now (15 Dec 2026)", () => {
    const failed = render(createElement(DomainDetail, { domain: detail({ state: "FAILED", recordsReady: false, records: [] }), onCheck: () => undefined, onRequestRemoval: () => undefined, onRetrySetup: () => undefined }));
    expect(failed).toContain("Retry setup");
    expect(failed).toContain("data-retry-setup");
    expect(failed).not.toContain("Check now");
    expect(failed).toContain("choose Retry setup");
    const verified = render(createElement(DomainDetail, { domain: detail({ state: "AWAITING_DNS" }), onCheck: () => undefined, onRetrySetup: () => undefined }));
    expect(verified).not.toContain("Retry setup");
    expect(verified).toContain("Check now");
  });

  it("long internationalised domains wrap", () => {
    const html = render(createElement(DomainDetail, { domain: detail({ displayDomain: "bücher-und-mehr-für-alle-leute.example-langer-name.de", domain: "xn--bcher-und-mehr-fr-alle-leute-xyz.example-langer-name.de" }) }));
    expect(html).toContain("break-all");
    expect(html).toContain("bücher-und-mehr");
  });

  it("the drift note lists what changed", () => {
    const html = render(createElement(DomainDetail, { domain: detail({ state: "DRIFTED", driftCodes: ["ASSOCIATION_MISSING", "DKIM_NOT_SUCCESS"] }) }));
    expect(html).toContain("The domain setup isn&#x27;t complete");
    expect(html).toContain("A DKIM record was removed or changed at your DNS provider");
    expect(html).not.toMatch(/ASSOCIATION_MISSING|association missing/);
  });
});

describe("add domain form and Super Admin list", () => {
  it("the form explains Q5 and labels its field", () => {
    const html = render(createElement(AddDomainForm, { onSubmit: () => undefined }));
    expect(html).toContain('for="email-domain"');
    expect(html).toContain("main domain or a subdomain");
    expect(html).toContain("your existing email keeps working");
  });

  it("the form shows the limit message as an alert", () => {
    const html = render(createElement(AddDomainForm, { onSubmit: () => undefined, disabled: true, error: "This workspace has reached its email domain limit." }));
    expect(html).toContain('role="alert"');
  });

  it("the Super Admin list is read only for domains and edits only the switch and limit", () => {
    const html = render(createElement(PlatformDomainList, {
      tenants: [{ tenantId: "t1", tenantName: "Acme Ltd", enabled: true, domainLimit: 3, domainCount: 1, sesTenantName: "unnatify-prod-tenant-abcdefghijkl" }],
      domains: [{ id: "d1", tenantId: "t1", tenantName: "Acme Ltd", domain: "acme.com", displayDomain: "acme.com", mailFromDomain: "bounce.acme.com", state: "DRIFTED", dkimStatus: "SUCCESS", mailFromStatus: "FAILED", verifiedAt: null, lastCheckedAt: null, nextCheckAt: null, driftCodes: ["MAIL_FROM_NOT_SUCCESS"], lastErrorCode: null, sesTenantName: "unnatify-prod-tenant-abcdefghijkl", sesTenantState: "ACTIVE" }],
      onSaveSettings: () => undefined,
    }));
    expect(html).toContain("Domains (read only)");
    expect(html).toContain("MAIL_FROM_NOT_SUCCESS");
    expect(html).toContain("Domain limit for Acme Ltd");
    expect(html).not.toMatch(/Repair|Restart|Delete|Remove/);
    const rowButtons = html.split('data-domain-row="d1"')[1]?.split("</tr>")[0] ?? "";
    expect(rowButtons).not.toContain("<button");
  });
});

describe("DKIM verification restart in the wizard (14 Dec 2026, G-W6)", () => {
  const timedOut = (dkimRestart: DomainDetailView["dkimRestart"]) => render(createElement(DomainDetail, { domain: detail({ state: "VERIFICATION_TIMED_OUT", dkimRestart }, null, { dkimStatus: "FAILED" }), onCheck: () => undefined, onRequestRemoval: () => undefined }));

  it("says 'Verification timed out — add the records, then Check again' and offers Check again", () => {
    const html = timedOut({ lastRestartAt: null, nextAllowedAt: null });
    expect(html).toContain("Verification timed out — add the records, then Check again.");
    expect(html).toMatch(/<button[^>]*>.*Check again<\/button>/);
    expect(html).not.toContain("Check now");
    expect(html).not.toContain("Super Admin");
  });

  it("shows a queued restart, the 6-hour wait, and a running check", () => {
    expect(timedOut({ lastRestartAt: "2026-12-14T10:00:00Z", nextAllowedAt: "2026-12-14T16:00:00Z", requested: true })).toContain("Verification restarted.");
    expect(timedOut({ lastRestartAt: "2026-12-14T10:00:00Z", nextAllowedAt: "2026-12-14T16:00:00Z", requested: false, code: "DKIM_RESTART_TOO_SOON" })).toContain("You can restart it again after");
    expect(timedOut({ lastRestartAt: null, nextAllowedAt: null, requested: false, code: "CHECK_IN_PROGRESS" })).toContain("A check is running right now.");
  });

  it("other states keep Check now and show no restart note", () => {
    const html = render(createElement(DomainDetail, { domain: detail({ state: "AWAITING_DNS" }), onCheck: () => undefined }));
    expect(html).toContain("Check now");
    expect(html).not.toContain("data-dkim-restart");
  });
});
