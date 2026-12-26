import { createHash, randomBytes, timingSafeEqual } from "crypto";

// Every secret of this module is 256 random bits behind a short prefix that says what it is for. The
// database keeps only the SHA-256 fingerprint: nothing stored can be used to sign in. (A slow password
// hash adds nothing here, because a random 256-bit value can't be guessed.)
export type McpSecretKind = "code" | "access" | "renew" | "agent";
const PREFIX: Record<McpSecretKind, string> = { code: "ucc_", access: "uca_", renew: "ucr_", agent: "ucg_" };

export function newMcpSecret(kind: McpSecretKind) {
  const value = `${PREFIX[kind]}${randomBytes(32).toString("base64url")}`;
  return { value, hash: fingerprint(value) };
}

export function fingerprint(value: string) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** The fingerprint to look up, or null when this can't be a secret of that kind. */
export function fingerprintOf(kind: McpSecretKind, value: unknown) {
  if (typeof value !== "string" || !value.startsWith(PREFIX[kind])) return null;
  return /^[A-Za-z0-9_-]{43}$/.test(value.slice(PREFIX[kind].length)) ? fingerprint(value) : null;
}

/** Which door a value in the request belongs to. Says nothing about whether it works. */
export const isAgentKey = (value: string) => value.startsWith(PREFIX.agent);

/** PKCE S256 (RFC 7636): does the verifier belong to the challenge sent at sign-in? */
export function verifierMatches(verifier: unknown, challenge: string) {
  if (typeof verifier !== "string" || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  const expected = Buffer.from(challenge, "utf8");
  const actual = Buffer.from(createHash("sha256").update(verifier, "ascii").digest("base64url"), "utf8");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
