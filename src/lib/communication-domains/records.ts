// P2 domain setup (p2-1 tasks 1.8 and 1.9): the DNS records a client adds, their status, and the
// plain-language explanations shown in the wizard. Pure and browser-safe (the wizard imports it).
//
// Rules from owner decision Q5 and p2-1 §1.9, enforced here and by tests:
//   * only the DKIM CNAMEs at <token>._domainkey.<domain> and, on the MAIL FROM name, one MX and one
//     SPF TXT are ever proposed;
//   * the apex MX, apex SPF and any DMARC record are read for display only, never changed, and the
//     apex SPF never gets include:amazonses.com;
//   * DKIM values come from what SES returned (token + signing hosted zone), never an assumed value.

export const SES_REGION = "ap-south-1";
export const MAIL_FROM_MX_HOST = `feedback-smtp.${SES_REGION}.amazonses.com`;
export const MAIL_FROM_MX_PRIORITY = 10;
export const MAIL_FROM_SPF = "v=spf1 include:amazonses.com ~all";
const DEFAULT_SIGNING_ZONE = "dkim.amazonses.com";

export type DnsRecordKey = `dkim-${number}` | "mail-from-mx" | "mail-from-spf";
export type DnsRecord = {
  key: DnsRecordKey;
  type: "CNAME" | "MX" | "TXT";
  /** Full name, no trailing dot. */
  name: string;
  /** The name relative to the From domain (what most DNS editors want when the zone is that domain). */
  relativeName: string;
  value: string;
  priority?: number;
  purpose: string;
  group: "DKIM" | "MAIL_FROM";
};

export type DomainRecordInput = {
  domain: string;
  mailFromDomain: string;
  dkimTokens: readonly string[];
  dkimSigningHostedZone?: string | null;
};

function relative(name: string, domain: string) {
  return name === domain ? "@" : name.endsWith(`.${domain}`) ? name.slice(0, -(domain.length + 1)) : name;
}

export function buildDnsRecords(input: DomainRecordInput): DnsRecord[] {
  const zone = (input.dkimSigningHostedZone || DEFAULT_SIGNING_ZONE).replace(/\.$/, "");
  const records: DnsRecord[] = input.dkimTokens.map((token, index) => {
    const name = `${token}._domainkey.${input.domain}`;
    return {
      key: `dkim-${index + 1}` as DnsRecordKey,
      type: "CNAME" as const,
      name,
      relativeName: relative(name, input.domain),
      value: `${token}.${zone}`,
      purpose: "Proves your domain lets Unnatify sign its email (DKIM).",
      group: "DKIM" as const,
    };
  });
  records.push({
    key: "mail-from-mx",
    type: "MX",
    name: input.mailFromDomain,
    relativeName: relative(input.mailFromDomain, input.domain),
    value: MAIL_FROM_MX_HOST,
    priority: MAIL_FROM_MX_PRIORITY,
    purpose: "Receives bounce reports for the bounce subdomain only. Your own mailboxes are not affected.",
    group: "MAIL_FROM",
  });
  records.push({
    key: "mail-from-spf",
    type: "TXT",
    name: input.mailFromDomain,
    relativeName: relative(input.mailFromDomain, input.domain),
    value: MAIL_FROM_SPF,
    purpose: "Lets our email service send for the bounce subdomain (SPF). Your main domain's SPF is not changed.",
    group: "MAIL_FROM",
  });
  return records;
}

export type AdvisoryStatus = "FOUND" | "NOT_FOUND" | "DIFFERENT" | "LOOKUP_FAILED";
export type AdvisoryRecordResult = { key: DnsRecordKey; status: AdvisoryStatus; seen?: string[] };
export type DnsAdvisory = {
  checkedAt: string;
  records: AdvisoryRecordResult[];
  hints: AdvisoryHint[];
  /** Read only, for the explanation. Never changed by the wizard. */
  dmarc: { found: boolean; policy: string | null; aspf: string | null; adkim: string | null } | null;
};
export type AdvisoryHint =
  | "DKIM_DOUBLED_SUFFIX"
  | "DKIM_FLATTENED_OR_PROXIED"
  | "MAIL_FROM_SECOND_SPF"
  | "MAIL_FROM_MX_CONFLICT"
  | "MAIL_FROM_SPF_CONFLICT"
  | "DNS_LOOKUP_FAILED";

export const HINT_TEXT: Record<AdvisoryHint, string> = {
  DKIM_DOUBLED_SUFFIX: "A DKIM record was found with your domain written twice (for example …_domainkey.acme.com.acme.com). Many DNS editors add the domain for you: enter only the part shown in the Host column.",
  DKIM_FLATTENED_OR_PROXIED: "A DKIM name answers with an address instead of a CNAME. If your DNS provider proxies or flattens records (for example Cloudflare's orange cloud), switch these three records to DNS only.",
  MAIL_FROM_SECOND_SPF: "The bounce subdomain has more than one SPF record. Keep only the one shown here; two SPF records make SPF fail.",
  MAIL_FROM_MX_CONFLICT: "The bounce subdomain already has a different MX record. Don't replace it: remove this domain and add it again with another bounce prefix, or ask your Super Admin.",
  MAIL_FROM_SPF_CONFLICT: "The bounce subdomain has an SPF record that doesn't include amazonses.com. Change only that subdomain's record to the value shown here.",
  DNS_LOOKUP_FAILED: "We couldn't reach DNS just now. This check is only a hint; our email service keeps checking on its own.",
};

export type RecordStatus = "CONFIRMED" | "FOUND" | "DIFFERENT" | "NOT_FOUND" | "UNKNOWN";
export const RECORD_STATUS_TEXT: Record<RecordStatus, { label: string; tone: "success" | "info" | "warning" | "neutral" | "danger" }> = {
  CONFIRMED: { label: "Confirmed", tone: "success" },
  FOUND: { label: "Found in DNS", tone: "info" },
  DIFFERENT: { label: "Different value found", tone: "warning" },
  NOT_FOUND: { label: "Not found in DNS", tone: "neutral" },
  UNKNOWN: { label: "Not checked yet", tone: "neutral" },
};

/** SES status is authoritative (E7); the advisory lookup only fills in the gap before it. */
export function recordStatus(record: DnsRecord, state: { dkimStatus?: string | null; mailFromStatus?: string | null }, advisory: DnsAdvisory | null | undefined): RecordStatus {
  if (record.group === "DKIM" && state.dkimStatus === "SUCCESS") return "CONFIRMED";
  if (record.group === "MAIL_FROM" && state.mailFromStatus === "SUCCESS") return "CONFIRMED";
  const seen = advisory?.records.find(item => item.key === record.key);
  if (!seen || seen.status === "LOOKUP_FAILED") return "UNKNOWN";
  if (seen.status === "FOUND") return "FOUND";
  if (seen.status === "DIFFERENT") return "DIFFERENT";
  return "NOT_FOUND";
}

export type DomainState =
  | "REQUESTED" | "PROVISIONING" | "AWAITING_DNS" | "VERIFIED" | "VERIFICATION_TIMED_OUT" | "FAILED"
  | "REVIEW_REQUIRED" | "DRIFTED" | "REMOVAL_REQUESTED" | "REMOVED";

export const DOMAIN_STATE_TEXT: Record<DomainState, { label: string; tone: "success" | "info" | "warning" | "neutral" | "danger"; help: string }> = {
  REQUESTED: { label: "Setting up", tone: "info", help: "We're preparing your domain with our email service. The DNS records appear here in a few minutes." },
  PROVISIONING: { label: "Setting up", tone: "info", help: "We're preparing your domain with our email service. The DNS records appear here in a few minutes." },
  AWAITING_DNS: { label: "Waiting for DNS", tone: "warning", help: "Add the records below at your DNS provider. We check automatically; DNS changes can take a few hours to show." },
  VERIFIED: { label: "Verified", tone: "success", help: "Verified: your DNS records are confirmed." },
  VERIFICATION_TIMED_OUT: { label: "Verification timed out", tone: "danger", help: "Our email service stopped checking before it found the records. Add the records below at your DNS provider, then choose Check again to restart verification." },
  FAILED: { label: "Setup failed", tone: "danger", help: "Setup couldn't finish. Your Super Admin has been shown the reason. Once it's fixed, choose Retry setup." },
  REVIEW_REQUIRED: { label: "Needs review", tone: "danger", help: "This domain needs a check by Unnatify before it can continue. Nothing has been changed." },
  DRIFTED: { label: "Records changed", tone: "danger", help: "This domain was verified, but a record no longer matches. Compare the records below with your DNS." },
  REMOVAL_REQUESTED: { label: "Removal requested", tone: "neutral", help: "An administrator will remove this domain from our email service. Nothing more is checked." },
  REMOVED: { label: "Removed", tone: "neutral", help: "This domain has been removed." },
};

export function domainStateText(state: string) {
  return DOMAIN_STATE_TEXT[state as DomainState] ?? { label: state, tone: "neutral" as const, help: "" };
}

/** p2-1 §1.9: explain DMARC alignment without ever asking for a DMARC change. */
export function dmarcExplanation(dmarc: DnsAdvisory["dmarc"]): string {
  if (!dmarc || !dmarc.found) {
    return "Your domain has no DMARC record. Verification works without it, but Gmail and Yahoo expect one from senders of bulk email. When you add one, use your own reporting address.";
  }
  const policy = dmarc.policy ? `p=${dmarc.policy}` : "a DMARC policy";
  const strictSpf = dmarc.aspf === "s";
  const strictDkim = dmarc.adkim === "s";
  const spfText = strictSpf
    ? "SPF alignment is strict (aspf=s), so SPF from the bounce subdomain won't align, but DKIM still does, which is enough for DMARC to pass."
    : "SPF aligns through the bounce subdomain (relaxed alignment).";
  const dkimText = strictDkim
    ? "DKIM signs as your exact domain, so it aligns even with strict DKIM alignment (adkim=s)."
    : "DKIM signs as your domain, so it aligns.";
  return `Your domain publishes ${policy}. ${dkimText} ${spfText} Keep your DMARC record as it is.`;
}
