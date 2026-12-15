import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  checkSigningCertUrl,
  createCertificateCache,
  createHttpsCertificateFetcher,
  parseSigningCertificate,
  pinnedSnsHost,
} from "../../../apps/communications/src/events/signing-certificate";
import {
  authenticateSnsBody,
  parseSnsEnvelope,
  snsCanonicalString,
  type EnvelopeExpectations,
} from "../../../apps/communications/src/events/sns-envelope";
import {
  CERT_URL,
  PINNED_HOST,
  TOPIC_ARN,
  VALIDATION_TEXT,
  canonical,
  certificatesFor,
  loadFixture,
  makeTestCertificate,
  notification,
  signEnvelope,
  subscriptionMessage,
  type TestSigner,
} from "./helpers";

// WP-8 / P1-3.3: SNS envelope parsing, topic and certificate-URL pinning, signature verification.

const EXPECT: EnvelopeExpectations = { topicArn: TOPIC_ARN, pinnedCertHost: PINNED_HOST };
let signer: TestSigner;
let other: TestSigner;

beforeAll(() => {
  signer = makeTestCertificate();
  other = makeTestCertificate();
});

afterEach(() => vi.restoreAllMocks());

describe("SNS envelope authentication", () => {
  it("accepts the production validation-notification fixture once it is genuinely signed (v2)", async () => {
    const fixture = loadFixture("sns-ses-topic-validation-notification.json");
    expect(fixture.Message).toBe(VALIDATION_TEXT);
    const signed = signEnvelope(fixture, signer);
    const { cache, fetcher } = certificatesFor(signer);
    const result = await authenticateSnsBody(JSON.stringify(signed), EXPECT, cache);
    expect(result).toMatchObject({ ok: true, envelope: { type: "Notification", message: VALIDATION_TEXT, signatureVersion: "2" } });
    expect(fetcher.calls).toEqual([[CERT_URL]]);
  });

  it("rejects the unmodified fixture: its signature is a placeholder", async () => {
    const { cache } = certificatesFor(signer);
    const result = await authenticateSnsBody(JSON.stringify(loadFixture("sns-ses-topic-validation-notification.json")), EXPECT, cache);
    expect(result).toMatchObject({ ok: false });
  });

  it("verifies SignatureVersion 1 (SHA1withRSA) and 2 (SHA256withRSA)", async () => {
    const { cache } = certificatesFor(signer);
    for (const version of ["1", "2"]) {
      const body = JSON.stringify(notification("{}", signer, { SignatureVersion: version }));
      expect((await authenticateSnsBody(body, EXPECT, cache)).ok).toBe(true);
    }
  });

  it("refuses version 1 when only version 2 is accepted, and unknown versions always", () => {
    const v1 = JSON.stringify(notification("{}", signer, { SignatureVersion: "1" }));
    expect(parseSnsEnvelope(v1, { ...EXPECT, acceptedSignatureVersions: ["2"] })).toMatchObject({ ok: false, code: "SNS_SIGNATURE_VERSION_UNSUPPORTED" });
    const v3 = JSON.stringify(notification("{}", signer, { SignatureVersion: "3" }));
    expect(parseSnsEnvelope(v3, EXPECT)).toMatchObject({ ok: false, code: "SNS_SIGNATURE_VERSION_UNSUPPORTED" });
  });

  it("includes Subject in the canonical string when present (and verifies)", async () => {
    const signed = notification("{}", signer, { Subject: "Amazon SES Email Event Notification" });
    const parsed = parseSnsEnvelope(JSON.stringify(signed), EXPECT);
    if (!parsed.ok) throw new Error(parsed.code);
    expect(snsCanonicalString(parsed.envelope)).toBe(canonical(signed));
    expect(snsCanonicalString(parsed.envelope)).toContain("Subject\nAmazon SES Email Event Notification\n");
    const { cache } = certificatesFor(signer);
    expect((await authenticateSnsBody(JSON.stringify(signed), EXPECT, cache)).ok).toBe(true);
  });

  it("rejects a wrong TopicArn before fetching any certificate, even when correctly signed", async () => {
    const { cache, fetcher } = certificatesFor(signer);
    for (const topic of ["arn:aws:sns:ap-south-1:111122223333:unnatify-ses-events", "arn:aws:sns:us-east-1:433464105528:unnatify-ses-events", `${TOPIC_ARN}-x`]) {
      const body = JSON.stringify(notification("{}", signer, { TopicArn: topic }));
      expect(await authenticateSnsBody(body, EXPECT, cache)).toMatchObject({ ok: false, code: "SNS_TOPIC_MISMATCH" });
    }
    expect(fetcher.calls).toHaveLength(0);
  });

  it("rejects certificate URLs off the pinned host or path without any fetch", async () => {
    const { cache, fetcher } = certificatesFor(signer);
    const bad = [
      "https://sns.us-east-1.amazonaws.com/SimpleNotificationService-abc.pem",
      "https://evil.example.com/SimpleNotificationService-abc.pem",
      "https://sns.ap-south-1.amazonaws.com.evil.example.com/SimpleNotificationService-abc.pem",
      "http://sns.ap-south-1.amazonaws.com/SimpleNotificationService-abc.pem",
      "https://sns.ap-south-1.amazonaws.com:8443/SimpleNotificationService-abc.pem",
      "https://user@sns.ap-south-1.amazonaws.com/SimpleNotificationService-abc.pem",
      "https://sns.ap-south-1.amazonaws.com/SimpleNotificationService-abc.pem?x=1",
      "https://sns.ap-south-1.amazonaws.com/other/SimpleNotificationService-abc.pem",
      "https://sns.ap-south-1.amazonaws.com/cert.pem",
      "https://sns.ap-south-1.amazonaws.com/SimpleNotificationService-../x.pem",
    ];
    for (const url of bad) {
      expect(checkSigningCertUrl(url, PINNED_HOST).ok, url).toBe(false);
      const body = JSON.stringify(notification("{}", signer, { SigningCertURL: url }));
      expect(await authenticateSnsBody(body, EXPECT, cache)).toMatchObject({ ok: false, code: "SNS_CERT_URL_REJECTED" });
    }
    expect(fetcher.calls).toHaveLength(0);
    expect(pinnedSnsHost("ap-south-1")).toBe(PINNED_HOST);
  });

  it("detects tampering with any signed field", async () => {
    const { cache } = certificatesFor(signer);
    const signed = notification('{"eventType":"Delivery"}', signer, { Subject: "s" });
    for (const [field, value] of [
      ["Message", '{"eventType":"Bounce"}'],
      ["MessageId", "00000000-0000-4000-8000-999999999999"],
      ["Timestamp", "2026-12-13T10:00:06.000Z"],
      ["Subject", "t"],
    ] as const) {
      const body = JSON.stringify({ ...signed, [field]: value });
      expect(await authenticateSnsBody(body, EXPECT, cache), field).toMatchObject({ ok: false, code: "SNS_SIGNATURE_INVALID" });
    }
    // Removing a signed Subject also breaks the signature.
    const withoutSubject: Record<string, unknown> = { ...signed };
    delete withoutSubject.Subject;
    expect(await authenticateSnsBody(JSON.stringify(withoutSubject), EXPECT, cache)).toMatchObject({ ok: false, code: "SNS_SIGNATURE_INVALID" });
  });

  it("rejects a signature made with another key", async () => {
    const { cache } = certificatesFor(signer);
    const body = JSON.stringify(notification("{}", other));
    expect(await authenticateSnsBody(body, EXPECT, cache)).toMatchObject({ ok: false, code: "SNS_SIGNATURE_INVALID" });
  });

  it("classifies structural failures with stable codes and never throws", async () => {
    const { cache } = certificatesFor(signer);
    const valid = notification("{}", signer);
    const cases: Array<[string, string]> = [
      ["not json", "SNS_BODY_NOT_JSON"],
      ["[1,2]", "SNS_ENVELOPE_INVALID"],
      ["null", "SNS_ENVELOPE_INVALID"],
      [JSON.stringify({ ...valid, Type: "Mystery" }), "SNS_TYPE_UNKNOWN"],
      [JSON.stringify({ ...valid, Type: undefined }), "SNS_ENVELOPE_INVALID"],
      [JSON.stringify({ ...valid, Message: "" }), "SNS_ENVELOPE_INVALID"],
      [JSON.stringify({ ...valid, Message: 42 }), "SNS_ENVELOPE_INVALID"],
      [JSON.stringify({ ...valid, MessageId: "bad id!" }), "SNS_ENVELOPE_INVALID"],
      [JSON.stringify({ ...valid, Timestamp: "yesterday" }), "SNS_ENVELOPE_INVALID"],
      [JSON.stringify({ ...valid, Signature: "%%%" }), "SNS_ENVELOPE_INVALID"],
      [JSON.stringify({ ...valid, SigningCertURL: undefined }), "SNS_ENVELOPE_INVALID"],
      [JSON.stringify({ ...valid, Subject: 7 }), "SNS_ENVELOPE_INVALID"],
      ["x".repeat(300 * 1024 + 1), "SNS_BODY_TOO_LARGE"],
    ];
    for (const [body, code] of cases) {
      expect(await authenticateSnsBody(body, EXPECT, cache)).toMatchObject({ ok: false, code });
    }
  });

  it("recognises (Un)SubscriptionConfirmation, verifies it, and never requests SubscribeURL", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network forbidden in tests"));
    const { cache, fetcher } = certificatesFor(signer);
    for (const type of ["SubscriptionConfirmation", "UnsubscribeConfirmation"] as const) {
      const signed = subscriptionMessage(type, signer);
      const result = await authenticateSnsBody(JSON.stringify(signed), EXPECT, cache);
      expect(result).toMatchObject({ ok: true, envelope: { type } });
      // Missing Token/SubscribeURL is structurally invalid for these types.
      const noToken: Record<string, unknown> = { ...signed };
      delete noToken.Token;
      expect(await authenticateSnsBody(JSON.stringify(noToken), EXPECT, cache)).toMatchObject({ ok: false, code: "SNS_ENVELOPE_INVALID" });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(fetcher.calls.every(([url]) => url === CERT_URL)).toBe(true);
  });
});

describe("signing-certificate cache and fetcher", () => {
  it("fetches once per URL, shares concurrent fetches, and does not cache failures", async () => {
    let fail = true;
    let calls = 0;
    const cache = createCertificateCache({
      pinnedHost: PINNED_HOST,
      fetcher: async () => {
        calls += 1;
        if (fail) throw new Error("timeout");
        return signer.pem;
      },
    });
    await expect(cache.get(CERT_URL)).rejects.toMatchObject({ code: "SNS_CERT_UNAVAILABLE" });
    fail = false;
    await Promise.all([cache.get(CERT_URL), cache.get(CERT_URL), cache.get(CERT_URL)]);
    await cache.get(CERT_URL);
    expect(calls).toBe(2);
    expect(cache.size()).toBe(1);
  });

  it("refetches after the TTL and evicts beyond maxEntries", async () => {
    // A fixed date broke once the test certificate (valid from "now - 1 day") moved past it; start
    // from the real clock so the certificate is always valid at t.
    let t = Date.now();
    let calls = 0;
    const cache = createCertificateCache({
      pinnedHost: PINNED_HOST,
      ttlMs: 1_000,
      maxEntries: 1,
      now: () => new Date(t),
      fetcher: async () => {
        calls += 1;
        return signer.pem;
      },
    });
    await cache.get(CERT_URL);
    t += 2_000;
    await cache.get(CERT_URL);
    expect(calls).toBe(2);
    await cache.get(`https://${PINNED_HOST}/SimpleNotificationService-1111.pem`);
    expect(cache.size()).toBe(1);
  });

  it("refuses an unpinned URL even if asked directly", async () => {
    let calls = 0;
    const cache = createCertificateCache({ pinnedHost: PINNED_HOST, fetcher: async () => (calls++, signer.pem) });
    await expect(cache.get("https://evil.example.com/SimpleNotificationService-1.pem")).rejects.toMatchObject({ code: "SNS_CERT_UNAVAILABLE" });
    expect(calls).toBe(0);
  });

  it("rejects expired, not-yet-valid and non-certificate content", async () => {
    const expired = makeTestCertificate({ notBefore: new Date("2020-01-01T00:00:00Z"), notAfter: new Date("2021-01-01T00:00:00Z") });
    const future = makeTestCertificate({ notBefore: new Date(Date.now() + 86_400_000 * 30), notAfter: new Date(Date.now() + 86_400_000 * 60) });
    expect(() => parseSigningCertificate(expired.pem, new Date())).toThrow("SNS_CERT_INVALID");
    expect(() => parseSigningCertificate(future.pem, new Date())).toThrow("SNS_CERT_INVALID");
    expect(() => parseSigningCertificate("<html>not a cert</html>", new Date())).toThrow("SNS_CERT_INVALID");
    expect(() => parseSigningCertificate("-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----", new Date())).toThrow("SNS_CERT_INVALID");

    const cache = createCertificateCache({ pinnedHost: PINNED_HOST, fetcher: async () => expired.pem });
    const body = JSON.stringify(notification("{}", expired));
    expect(await authenticateSnsBody(body, EXPECT, cache)).toMatchObject({ ok: false, code: "SNS_CERT_INVALID" });
  });

  it("the HTTPS fetcher refuses redirects, unpinned URLs and oversized bodies", async () => {
    const fetchImpl = vi.fn(async () => new Response(signer.pem, { status: 200 }));
    const fetcher = createHttpsCertificateFetcher({ pinnedHost: PINNED_HOST, fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(await fetcher(CERT_URL)).toBe(signer.pem);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(CERT_URL);
    expect(init.redirect).toBe("error");
    expect(init.method).toBe("GET");

    await expect(fetcher("https://evil.example.com/SimpleNotificationService-1.pem")).rejects.toMatchObject({ code: "SNS_CERT_UNAVAILABLE" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const big = createHttpsCertificateFetcher({ pinnedHost: PINNED_HOST, fetchImpl: (async () => new Response("x".repeat(20_000))) as unknown as typeof fetch });
    await expect(big(CERT_URL)).rejects.toMatchObject({ code: "SNS_CERT_INVALID" });
    const notFound = createHttpsCertificateFetcher({ pinnedHost: PINNED_HOST, fetchImpl: (async () => new Response("", { status: 404 })) as unknown as typeof fetch });
    await expect(notFound(CERT_URL)).rejects.toMatchObject({ code: "SNS_CERT_UNAVAILABLE" });
  });
});
