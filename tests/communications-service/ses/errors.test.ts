import { describe, expect, it } from "vitest";
import { classifySesError, SES_ERROR_NAME_RULES } from "../../../apps/communications/src/ses/errors";
import { awsError, netError } from "./fixtures";

// WP-7 failure taxonomy: every mapped SDK error name/code, plus the ambiguous defaults.
describe("SES failure taxonomy: SDK error names", () => {
  const cases: Array<[string, number, string, string, string]> = [
    // name, http status, class, outcome, code
    // Coordinator decisions 2026-12-13 (LEDGER WP-7): modelled 5xx → UNKNOWN_ACCEPTANCE (no retry);
    // CONFIGURATION → TRANSIENT (the message is held while the adapter is paused).
    // Coordinator note 2026-12-13: account pauses (ACCOUNT_PAUSED) are held as TRANSIENT too.
    ["TooManyRequestsException", 429, "RETRYABLE", "TRANSIENT", "SES_THROTTLED"],
    ["ThrottlingException", 400, "RETRYABLE", "TRANSIENT", "SES_THROTTLED"],
    ["Throttling", 400, "RETRYABLE", "TRANSIENT", "SES_THROTTLED"],
    ["LimitExceededException", 400, "RETRYABLE", "TRANSIENT", "SES_THROTTLED"],
    ["InternalServiceErrorException", 500, "UNKNOWN_ACCEPTANCE", "UNKNOWN_ACCEPTANCE", "SES_SERVICE_ERROR"],
    ["InternalFailure", 500, "UNKNOWN_ACCEPTANCE", "UNKNOWN_ACCEPTANCE", "SES_SERVICE_ERROR"],
    ["ServiceUnavailable", 503, "UNKNOWN_ACCEPTANCE", "UNKNOWN_ACCEPTANCE", "SES_SERVICE_ERROR"],
    ["ServiceUnavailableException", 503, "UNKNOWN_ACCEPTANCE", "UNKNOWN_ACCEPTANCE", "SES_SERVICE_ERROR"],
    ["MessageRejected", 400, "PERMANENT", "REJECTED", "SES_MESSAGE_REJECTED"],
    ["BadRequestException", 400, "PERMANENT", "REJECTED", "SES_INVALID_REQUEST"],
    ["ValidationException", 400, "PERMANENT", "REJECTED", "SES_INVALID_REQUEST"],
    ["InvalidParameterValue", 400, "PERMANENT", "REJECTED", "SES_INVALID_REQUEST"],
    ["SerializationException", 400, "PERMANENT", "REJECTED", "SES_INVALID_REQUEST"],
    ["AccountSuspendedException", 400, "ACCOUNT_PAUSED", "TRANSIENT", "SES_ACCOUNT_SUSPENDED"],
    ["SendingPausedException", 400, "ACCOUNT_PAUSED", "TRANSIENT", "SES_SENDING_PAUSED"],
    ["AccessDeniedException", 403, "CONFIGURATION", "TRANSIENT", "SES_ACCESS_DENIED"],
    ["AccessDenied", 403, "CONFIGURATION", "TRANSIENT", "SES_ACCESS_DENIED"],
    ["UnrecognizedClientException", 403, "CONFIGURATION", "TRANSIENT", "SES_AUTH_FAILED"],
    ["InvalidClientTokenId", 403, "CONFIGURATION", "TRANSIENT", "SES_AUTH_FAILED"],
    ["InvalidSignatureException", 403, "CONFIGURATION", "TRANSIENT", "SES_AUTH_FAILED"],
    ["SignatureDoesNotMatch", 403, "CONFIGURATION", "TRANSIENT", "SES_AUTH_FAILED"],
    ["IncompleteSignature", 400, "CONFIGURATION", "TRANSIENT", "SES_AUTH_FAILED"],
    ["MissingAuthenticationToken", 403, "CONFIGURATION", "TRANSIENT", "SES_AUTH_FAILED"],
    ["ExpiredTokenException", 403, "CONFIGURATION", "TRANSIENT", "SES_AUTH_FAILED"],
    ["NotFoundException", 404, "CONFIGURATION", "TRANSIENT", "SES_RESOURCE_NOT_FOUND"],
    ["MailFromDomainNotVerifiedException", 400, "CONFIGURATION", "TRANSIENT", "SES_MAIL_FROM_NOT_VERIFIED"],
  ];

  it.each(cases)("%s (%i) → %s / %s / %s", (name, status, failureClass, outcome, errorCode) => {
    const failure = classifySesError(awsError(name, status));
    expect(failure).toMatchObject({ failureClass, outcome, errorCode, providerErrorName: name, httpStatus: status });
    expect(failure.retryable).toBe(failureClass === "RETRYABLE" || failureClass === "CONFIGURATION" || failureClass === "ACCOUNT_PAUSED");
    // WP-3P F7: an account pause is held briefly (the sender resumes itself on SendingEnabled); configuration 300 s.
    if (failureClass === "ACCOUNT_PAUSED") expect(failure).toMatchObject({ pauseSending: true, retryAfterSeconds: 20, alert: { code: "SES_ACCOUNT_PAUSED", errorCode } });
    if (failureClass === "CONFIGURATION") expect(failure).toMatchObject({ pauseSending: true, retryAfterSeconds: 300, alert: { code: "SES_CONFIGURATION" } });
    if (failureClass === "UNKNOWN_ACCEPTANCE") expect(failure).toMatchObject({ retryable: false, pauseSending: false });
  });

  it("only throttling stays retryable among provider responses; every 5xx is ambiguous", () => {
    for (const status of [500, 502, 503, 504]) {
      expect(classifySesError(awsError("InternalServiceErrorException", status)).outcome).toBe("UNKNOWN_ACCEPTANCE");
      expect(classifySesError(awsError("SomethingUnmodelled", status))).toMatchObject({ outcome: "UNKNOWN_ACCEPTANCE", retryable: false });
    }
    expect(classifySesError(awsError("TooManyRequestsException", 429))).toMatchObject({ outcome: "TRANSIENT", retryable: true });
  });

  it("an account pause holds the message (TRANSIENT, its own code, pause + SES_ACCOUNT_PAUSED alert) instead of rejecting it", () => {
    for (const [name, errorCode] of [["SendingPausedException", "SES_SENDING_PAUSED"], ["AccountSuspendedException", "SES_ACCOUNT_SUSPENDED"]] as const) {
      expect(classifySesError(awsError(name, 400))).toMatchObject({
        failureClass: "ACCOUNT_PAUSED",
        outcome: "TRANSIENT",
        errorCode,
        retryable: true,
        pauseSending: true,
        alert: { code: "SES_ACCOUNT_PAUSED", errorCode, providerErrorName: name },
      });
    }
  });

  it("a configuration failure holds the message (TRANSIENT) instead of rejecting it", () => {
    for (const [name, status] of [["AccessDeniedException", 403], ["NotFoundException", 404], ["UnrecognizedClientException", 403]] as const) {
      const failure = classifySesError(awsError(name, status));
      expect(failure).toMatchObject({ failureClass: "CONFIGURATION", outcome: "TRANSIENT", retryable: true, pauseSending: true });
      expect(failure.outcome).not.toBe("REJECTED");
    }
  });

  it("every rule in the table is covered by a test case", () => {
    const tested = new Set(cases.map(([name]) => name));
    const untested = Object.keys(SES_ERROR_NAME_RULES).filter(name => !tested.has(name) && !["AbortError", "CredentialsProviderError"].includes(name));
    expect(untested).toEqual([]);
  });

  it("configuration failures pause sending and raise an alert intent; account pauses too", () => {
    for (const name of ["AccessDeniedException", "NotFoundException", "MailFromDomainNotVerifiedException"]) {
      const failure = classifySesError(awsError(name, 403));
      expect(failure.pauseSending).toBe(true);
      expect(failure.alert).toMatchObject({ code: "SES_CONFIGURATION" });
    }
    for (const name of ["SendingPausedException", "AccountSuspendedException"]) {
      expect(classifySesError(awsError(name, 400))).toMatchObject({ pauseSending: true, alert: { code: "SES_ACCOUNT_PAUSED" } });
    }
    expect(classifySesError(awsError("MessageRejected", 400))).toMatchObject({ pauseSending: false, alert: null });
    expect(classifySesError(awsError("TooManyRequestsException", 429))).toMatchObject({ pauseSending: false, alert: null, retryAfterSeconds: 1 });
  });

  it("a BadRequest about the tenant or configuration set is a configuration failure", () => {
    const tenant = Object.assign(awsError("BadRequestException", 400), { message: "Tenant unnatify-platform is not associated with the configuration set" });
    expect(classifySesError(tenant)).toMatchObject({ failureClass: "CONFIGURATION", errorCode: "SES_TENANT_CONFIGURATION", pauseSending: true });
  });

  it("uses the parsed Code when the name is generic", () => {
    expect(classifySesError(Object.assign(new Error("x"), { name: "SESv2ServiceException", Code: "MessageRejected", $metadata: { httpStatusCode: 400 } }))).toMatchObject({ failureClass: "PERMANENT", errorCode: "SES_MESSAGE_REJECTED" });
  });

  it("never carries the provider's message text", () => {
    const failure = classifySesError(Object.assign(awsError("MessageRejected", 400), { message: "Email address is not verified: person@example.com" }));
    expect(JSON.stringify(failure)).not.toContain("person@example.com");
  });
});

describe("SES failure taxonomy: network and ambiguous acceptance", () => {
  it("failures before a connection existed are retryable", () => {
    for (const code of ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH"]) {
      expect(classifySesError(netError(code))).toMatchObject({ failureClass: "RETRYABLE", outcome: "TRANSIENT", errorCode: "SES_NETWORK_UNREACHABLE" });
    }
    const connectTimeout = Object.assign(new Error("@smithy/node-http-handler - the request socket did not establish a connection with the server within the configured timeout of 3000 ms."), { name: "TimeoutError" });
    expect(classifySesError(connectTimeout)).toMatchObject({ failureClass: "RETRYABLE", errorCode: "SES_CONNECT_TIMEOUT" });
    expect(classifySesError(netError("ETIMEDOUT", { syscall: "connect" }))).toMatchObject({ failureClass: "RETRYABLE", errorCode: "SES_CONNECT_TIMEOUT" });
    expect(classifySesError(netError("CERT_HAS_EXPIRED"))).toMatchObject({ failureClass: "RETRYABLE", errorCode: "SES_TLS_FAILURE" });
    expect(classifySesError(netError("ERR_SSL_WRONG_VERSION_NUMBER"))).toMatchObject({ failureClass: "RETRYABLE", errorCode: "SES_TLS_FAILURE" });
  });

  it("timeouts and resets after connecting are UNKNOWN_ACCEPTANCE, never retryable", () => {
    const requestTimeout = Object.assign(new Error("@smithy/node-http-handler - [ERROR] a request has exceeded the configured 10000 ms requestTimeout."), { name: "TimeoutError", code: "ETIMEDOUT" });
    const smithyReset = Object.assign(new Error("read ECONNRESET"), { name: "TimeoutError", code: "ECONNRESET" });
    const socketIdle = Object.assign(new Error("@smithy/node-http-handler - the request socket timed out after 10000 ms of inactivity"), { name: "TimeoutError" });
    for (const [error, code] of [
      [requestTimeout, "SES_REQUEST_TIMEOUT"],
      [smithyReset, "SES_CONNECTION_RESET"],
      [netError("EPIPE"), "SES_CONNECTION_RESET"],
      [socketIdle, "SES_REQUEST_TIMEOUT"],
      [Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }), "SES_CONNECTION_RESET"],
      [Object.assign(new Error("socket hang up"), {}), "SES_CONNECTION_RESET"],
      [Object.assign(new Error("aborted"), { name: "AbortError" }), "SES_ABORTED"],
    ] as const) {
      const failure = classifySesError(error);
      expect(failure).toMatchObject({ failureClass: "UNKNOWN_ACCEPTANCE", outcome: "UNKNOWN_ACCEPTANCE", errorCode: code, retryable: false, pauseSending: false });
    }
  });

  it("an unmodelled 5xx, an unparseable 2xx and unknown errors are UNKNOWN_ACCEPTANCE", () => {
    expect(classifySesError(awsError("UnknownError", 502))).toMatchObject({ failureClass: "UNKNOWN_ACCEPTANCE", errorCode: "SES_UNEXPECTED_STATUS" });
    expect(classifySesError(Object.assign(new SyntaxError("Unexpected token <"), { $response: { statusCode: 200 } }))).toMatchObject({ failureClass: "UNKNOWN_ACCEPTANCE", errorCode: "SES_UNPARSEABLE_RESPONSE" });
    expect(classifySesError(awsError("SomethingNew", 400))).toMatchObject({ failureClass: "UNKNOWN_ACCEPTANCE", errorCode: "SES_UNCLASSIFIED" });
    expect(classifySesError(new Error("boom"))).toMatchObject({ failureClass: "UNKNOWN_ACCEPTANCE", errorCode: "SES_UNCLASSIFIED" });
    expect(classifySesError("a string")).toMatchObject({ failureClass: "UNKNOWN_ACCEPTANCE" });
    expect(classifySesError(null)).toMatchObject({ failureClass: "UNKNOWN_ACCEPTANCE" });
  });

  it("an unnamed 403 is configuration and an unnamed 429 is retryable", () => {
    expect(classifySesError(awsError("UnknownError", 403))).toMatchObject({ failureClass: "CONFIGURATION", errorCode: "SES_ACCESS_DENIED" });
    expect(classifySesError(awsError("UnknownError", 429))).toMatchObject({ failureClass: "RETRYABLE", errorCode: "SES_THROTTLED" });
  });

  it("credential provider errors are configuration (nothing was sent)", () => {
    expect(classifySesError(Object.assign(new Error("Could not resolve credentials"), { name: "CredentialsProviderError" }))).toMatchObject({ failureClass: "CONFIGURATION", errorCode: "SES_CREDENTIALS_UNAVAILABLE" });
  });
});
