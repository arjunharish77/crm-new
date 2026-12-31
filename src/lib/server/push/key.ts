import { createPrivateKey, generateKeyPairSync, type KeyObject } from "node:crypto";
import { executeAsSystem, queryOneAsSystem } from "@/lib/db/query";
import { openSecretJson, sealSecretJson } from "@/lib/server/secret-encryption";
import { credentialRef } from "@/lib/server/secret-locations";

// The key pair the CRM signs its alerts with: one for the whole installation, made the first time it is needed. Browsers
// tie a device to the public half, so it never changes by itself.
export type PushKey = { publicKey: string; privateKey: KeyObject };
const ID = "web", context = { purpose: "push.key" as const, tenantId: null, ref: credentialRef("push.key", ID) };
let known: Promise<PushKey> | null = null;

const stored = () => queryOneAsSystem<{ publicKey: string; privateKey: unknown }>(`select "publicKey", "privateKey" from "PushKey" where id = $1`, [ID]);
async function readOrMake(): Promise<PushKey> {
  let row = await stored();
  if (!row) {
    const { x, y, d } = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" });
    const publicKey = Buffer.concat([Buffer.from([4]), Buffer.from(x!, "base64url"), Buffer.from(y!, "base64url")]).toString("base64url");
    // Two processes that start together: the first one's stays, and both read that one.
    await executeAsSystem(`insert into "PushKey" (id, "publicKey", "privateKey") values ($1, $2, $3::jsonb) on conflict (id) do nothing`, [ID, publicKey, JSON.stringify(sealSecretJson({ d }, context))]);
    row = await stored();
  }
  if (!row) throw new Error("PUSH_KEY_MISSING");
  const point = Buffer.from(row.publicKey, "base64url"), { d } = openSecretJson<{ d: string }>(row.privateKey, context);
  const privateKey = createPrivateKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url"), d } });
  return { publicKey: row.publicKey, privateKey };
}
export function pushKey(): Promise<PushKey> {
  known ??= readOrMake().catch((error) => { known = null; throw error; });
  return known;
}
export function forgetPushKeyForTests() { known = null; }
