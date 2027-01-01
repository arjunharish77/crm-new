import { pbkdf2Sync, randomBytes, timingSafeEqual } from "crypto";

const iterations = 210_000;
const keyLength = 32;
const digest = "sha256";

// The sign-in refuses a longer one, so nothing may set a longer one either (the setup route and
// scripts/create-admin.js).
export const MAX_PASSWORD_LENGTH = 200;

export function hashPassword(password: string) {
  const salt = randomBytes(16).toString("hex");
  const hash = pbkdf2Sync(password, salt, iterations, keyLength, digest).toString("hex");
  return `pbkdf2$${iterations}$${salt}$${hash}`;
}

export function verifyPassword(password: string, stored: string) {
  const [scheme, iterationText, salt, hash] = stored.split("$");
  if (scheme !== "pbkdf2" || !iterationText || !salt || !hash) return false;
  const incoming = pbkdf2Sync(password, salt, Number(iterationText), keyLength, digest);
  const existing = Buffer.from(hash, "hex");
  return incoming.length === existing.length && timingSafeEqual(incoming, existing);
}
