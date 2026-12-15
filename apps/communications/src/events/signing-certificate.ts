import { X509Certificate } from "node:crypto";

// SNS signing certificates (p1-3 Task P1-3.3). The ONLY outbound request the event worker ever
// makes besides SQS itself is fetching the certificate named by an envelope's SigningCertURL, and
// only after that URL passed `checkSigningCertUrl` (https, the pinned host, the SNS certificate
// path shape, no port/user/query/fragment). No other URL from a message (SubscribeURL,
// UnsubscribeURL, links in the SES payload) is ever requested.
//
// Trust: SNS does not chain its signing certificate to a CA we can check offline. The trust anchor
// is the TLS connection to the pinned AWS host (fetch verifies the server certificate against the
// system roots) plus the host/path pin itself. The fetched PEM must parse as an RSA X.509
// certificate inside its validity period.

export const SNS_CERT_PATH = /^\/SimpleNotificationService-[A-Za-z0-9]{1,64}\.pem$/;
const MAX_CERT_BYTES = 16 * 1024;

export type CertUrlCheck = Readonly<{ ok: true; url: string }> | Readonly<{ ok: false; code: "SNS_CERT_URL_REJECTED" }>;

/** The host every signing certificate must come from, derived from the validated region. */
export function pinnedSnsHost(region: string): string {
  return `sns.${region}.amazonaws.com`;
}

/** Validates a SigningCertURL without touching the network. */
export function checkSigningCertUrl(value: unknown, pinnedHost: string): CertUrlCheck {
  const reject: CertUrlCheck = Object.freeze({ ok: false, code: "SNS_CERT_URL_REJECTED" });
  if (typeof value !== "string" || value.length > 512) return reject;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return reject;
  }
  if (url.protocol !== "https:") return reject;
  // `hostname` is already lower-cased by URL; compare exactly (no suffix matching).
  if (url.hostname !== pinnedHost || url.port !== "") return reject;
  if (url.username || url.password || url.search || url.hash) return reject;
  if (!SNS_CERT_PATH.test(url.pathname)) return reject;
  return Object.freeze({ ok: true, url: `https://${pinnedHost}${url.pathname}` });
}

/** Fetches a certificate PEM. Implementations must only be called with a checked URL. */
export type CertificateFetcher = (url: string) => Promise<string>;

export type CertificateCache = {
  /** Returns a parsed, currently valid certificate for an already checked URL. */
  get(url: string): Promise<X509Certificate>;
  size(): number;
};

export class CertificateError extends Error {
  readonly code: "SNS_CERT_UNAVAILABLE" | "SNS_CERT_INVALID";
  constructor(code: "SNS_CERT_UNAVAILABLE" | "SNS_CERT_INVALID") {
    super(code);
    this.name = "CertificateError";
    this.code = code;
  }
}

/** Parses a PEM and checks that it is an RSA certificate valid at `now`. */
export function parseSigningCertificate(pem: string, now: Date): X509Certificate {
  if (typeof pem !== "string" || pem.length > MAX_CERT_BYTES || !pem.includes("-----BEGIN CERTIFICATE-----")) {
    throw new CertificateError("SNS_CERT_INVALID");
  }
  let cert: X509Certificate;
  try {
    cert = new X509Certificate(pem);
  } catch {
    throw new CertificateError("SNS_CERT_INVALID");
  }
  if (cert.publicKey.asymmetricKeyType !== "rsa") throw new CertificateError("SNS_CERT_INVALID");
  const from = new Date(cert.validFrom).getTime();
  const to = new Date(cert.validTo).getTime();
  if (!Number.isFinite(from) || !Number.isFinite(to) || now.getTime() < from || now.getTime() > to) {
    throw new CertificateError("SNS_CERT_INVALID");
  }
  return cert;
}

/**
 * Caches certificates per URL (SNS rotates by publishing a new URL, so a URL's content is stable).
 * Concurrent requests for one URL share one fetch; failures are not cached; entries expire after
 * `ttlMs` and are re-checked for validity on every use; at most `maxEntries` are kept.
 */
export function createCertificateCache(options: {
  fetcher: CertificateFetcher;
  pinnedHost: string;
  ttlMs?: number;
  maxEntries?: number;
  now?: () => Date;
}): CertificateCache {
  const ttlMs = options.ttlMs ?? 24 * 60 * 60 * 1000;
  const maxEntries = options.maxEntries ?? 16;
  const now = options.now ?? (() => new Date());
  const entries = new Map<string, { cert: X509Certificate; expiresAt: number }>();
  const pending = new Map<string, Promise<X509Certificate>>();

  const load = async (url: string): Promise<X509Certificate> => {
    let pem: string;
    try {
      pem = await options.fetcher(url);
    } catch {
      throw new CertificateError("SNS_CERT_UNAVAILABLE");
    }
    const cert = parseSigningCertificate(pem, now());
    if (entries.size >= maxEntries) {
      const oldest = entries.keys().next().value;
      if (oldest !== undefined) entries.delete(oldest);
    }
    entries.set(url, { cert, expiresAt: now().getTime() + ttlMs });
    return cert;
  };

  return {
    async get(url) {
      // Defence in depth: the cache refuses anything but a checked, pinned certificate URL.
      const checked = checkSigningCertUrl(url, options.pinnedHost);
      if (!checked.ok || checked.url !== url) throw new CertificateError("SNS_CERT_UNAVAILABLE");
      const hit = entries.get(url);
      if (hit && hit.expiresAt > now().getTime()) {
        const t = now().getTime();
        if (t <= new Date(hit.cert.validTo).getTime()) return hit.cert;
      }
      if (hit) entries.delete(url);
      const inFlight = pending.get(url);
      if (inFlight) return inFlight;
      const promise = load(url).finally(() => pending.delete(url));
      pending.set(url, promise);
      return promise;
    },
    size: () => entries.size,
  };
}

/**
 * The production fetcher: HTTPS GET of a checked URL with redirects refused, a 5 s timeout and a
 * 16 KiB cap. Never used in tests (they inject a local fetcher).
 */
export function createHttpsCertificateFetcher(options: { pinnedHost: string; timeoutMs?: number; fetchImpl?: typeof fetch }): CertificateFetcher {
  const fetchImpl = options.fetchImpl ?? fetch;
  return async url => {
    const checked = checkSigningCertUrl(url, options.pinnedHost);
    if (!checked.ok) throw new CertificateError("SNS_CERT_UNAVAILABLE");
    const response = await fetchImpl(checked.url, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs ?? 5_000),
      headers: { accept: "application/x-pem-file, text/plain" },
    });
    if (!response.ok) throw new CertificateError("SNS_CERT_UNAVAILABLE");
    const length = Number(response.headers.get("content-length") ?? "0");
    if (length > MAX_CERT_BYTES) throw new CertificateError("SNS_CERT_INVALID");
    const text = await response.text();
    if (text.length > MAX_CERT_BYTES) throw new CertificateError("SNS_CERT_INVALID");
    return text;
  };
}
