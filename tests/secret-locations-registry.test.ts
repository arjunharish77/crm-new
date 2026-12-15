import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";
import { describe, expect, it } from "vitest";
import { credentialRef, isRegisteredSecretPurpose, SECRET_LOCATIONS, SECRET_PURPOSES, secretLocationOf } from "@/lib/server/secret-locations";
import { encryptSecretAtRest, sealSecret } from "@/lib/server/secret-encryption";

// G5 §3.1 / §3.6 rule 4 / §4.4: the one registry of sealed secrets, and source scans that keep
// call sites, `v1:` literals and exports honest.
const ROOT = join(__dirname, "..");
function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}
const SRC = sourceFiles(join(ROOT, "src"));
const read = (path: string) => readFileSync(path, "utf8");

describe("secret-location registry", () => {
  it("every purpose has exactly one location and every entry names a registered purpose", () => {
    for (const purpose of SECRET_PURPOSES) {
      const locations = new Set(SECRET_LOCATIONS.filter((entry) => entry.purpose === purpose).map((entry) => entry.location));
      expect([purpose, locations.size]).toEqual([purpose, 1]);
    }
    for (const entry of SECRET_LOCATIONS) {
      expect(isRegisteredSecretPurpose(entry.purpose)).toBe(true);
      expect(entry.columns.length).toBeGreaterThan(0);
      expect(entry.tenantColumn === null || typeof entry.tenantColumn === "string").toBe(true);
    }
  });

  it("covers the four locations the old backfill missed (G-10)", () => {
    const tables = new Set(SECRET_LOCATIONS.map((entry) => entry.table));
    for (const table of ["TenantAppSecret", "VoiceProviderSettings", "AiProviderSettings"]) expect(tables.has(table)).toBe(true);
    expect(SECRET_LOCATIONS.some((entry) => entry.shape.kind === "json-field" && entry.shape.fields.includes("plivoAuthTokenEncrypted"))).toBe(true);
  });

  it("G5 review fixes: the telephony call-update token is registered, audited reveals are marked, platform scope is explicit", () => {
    const byPurpose = (purpose: string) => SECRET_LOCATIONS.find((entry) => entry.purpose === purpose)!;
    expect(byPurpose("telephony.call_update_token")).toMatchObject({ location: "telephony", table: "IntegrationSetting", columns: ["webhookToken"], shape: { kind: "scalar" }, idColumn: "id", tenantColumn: "tenantId", where: "type = 'TELEPHONY'", reveal: "audited" });
    expect(credentialRef("telephony.call_update_token", "setting-1")).toBe("credref:telephony:setting-1");
    for (const purpose of ["comm_provider.webhook_token", "inbound_webhook.secret", "telephony.webhook_secret"]) expect([purpose, byPurpose(purpose).reveal]).toEqual([purpose, "audited"]);
    expect(byPurpose("webhook_subscription.secret").platformWhenNull).toBe(true);
  });

  it("builds credential references from the location, never from input text", () => {
    expect(credentialRef("telephony.webhook_secret", "setting-1")).toBe("credref:telephony:setting-1");
    expect(credentialRef("api_key.secret", "x y")).toBeNull();
    expect(credentialRef("api_key.secret", null)).toBeNull();
    expect(secretLocationOf("marketplace.signing_secret")).toBe("marketplace_app_secret");
  });

  it("refuses an unregistered purpose at seal time", () => {
    expect(() => sealSecret("x", { purpose: "telephony.unknown_header" as never, tenantId: "t" })).toThrow("SECRET_PURPOSE_UNREGISTERED");
    expect(() => encryptSecretAtRest("x", { purpose: "" as never, tenantId: null })).toThrow("SECRET_PURPOSE_UNREGISTERED");
  });

  it("every purpose-like string used in source is registered (catches a typo or a new unregistered secret)", () => {
    const prefixes = new Set(SECRET_PURPOSES.map((purpose) => purpose.split(".")[0]));
    const unregistered: string[] = [];
    for (const file of SRC) {
      const text = read(file);
      if (!/secret-(encryption|locations|access)|telephony-secrets/.test(text)) continue;
      for (const match of text.matchAll(/["']([a-z][a-z0-9_]*)\.([a-z][a-z0-9_]*)["']/g)) {
        if (!prefixes.has(match[1])) continue;
        const purpose = `${match[1]}.${match[2]}`;
        if (!isRegisteredSecretPurpose(purpose)) unregistered.push(`${relative(ROOT, file)}: ${purpose}`);
      }
    }
    expect(unregistered).toEqual([]);
  });

  it("every seal/open call in src passes a context argument", () => {
    const calls = /\b(encryptSecretAtRest|decryptSecretAtRest|decryptSecretAtRestOrNull|sealSecret|readStoredSecret|resealStoredSecret|resealStoredSecretOrNull|sealSecretJson|openSecretJson|secretJsonKeys)\(/g;
    const missing: string[] = [];
    for (const file of SRC) {
      if (file.endsWith("secret-encryption.ts")) continue;
      const text = read(file);
      for (const match of text.matchAll(calls)) {
        if (/function\s+$/.test(text.slice(Math.max(0, match.index! - 10), match.index))) continue;
        let depth = 1;
        let commas = 0;
        let i = match.index! + match[0].length;
        for (; i < text.length && depth; i++) {
          const char = text[i];
          if ("([{".includes(char)) depth++;
          else if (")]}".includes(char)) depth--;
          else if (char === "," && depth === 1) commas++;
        }
        if (commas === 0) missing.push(`${relative(ROOT, file)}: ${match[1]}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("no hardcoded v1: ciphertext prefix outside the crypto module (G-9)", () => {
    // log-redaction.ts only recognises ciphertext shapes to mask them in logs.
    const allowed = new Set(["src/lib/server/secret-encryption.ts", "src/lib/log-redaction.ts"]);
    const offenders = SRC.filter((file) => !allowed.has(relative(ROOT, file)) && /["'`]v1:|LIKE 'v1:|like 'v1:/.test(read(file))).map((file) => relative(ROOT, file));
    expect(offenders).toEqual([]);
  });
});

describe("export guard (G5 §3.6 rule 4)", () => {
  const exportFiles = SRC.filter((file) => /src\/lib\/server\/(exports|privacy|archive-[a-z-]+)\.ts$/.test(file));

  it("finds the export and privacy modules", () => {
    expect(exportFiles.map((file) => relative(ROOT, file)).sort()).toEqual(expect.arrayContaining(["src/lib/server/exports.ts", "src/lib/server/privacy.ts"]));
  });

  it("no registered secret column is read by an export, privacy or archive query", () => {
    const leaks: string[] = [];
    for (const file of exportFiles) {
      const text = read(file);
      for (const entry of SECRET_LOCATIONS) {
        const tableRef = new RegExp(`(from|join)\\s+"${entry.table}"(\\s+(as\\s+)?([a-z_][a-z0-9_]*))?`, "gi");
        for (const match of text.matchAll(tableRef)) {
          const alias = match[4] && !/^(on|where|left|inner|join|order|group|limit)$/i.test(match[4]) ? match[4] : null;
          if (alias && new RegExp(`\\b${alias}\\.\\*`).test(text)) leaks.push(`${relative(ROOT, file)}: ${alias}.* on "${entry.table}"`);
          if (new RegExp(`select\\s+\\*\\s+from\\s+"${entry.table}"`, "i").test(text)) leaks.push(`${relative(ROOT, file)}: select * from "${entry.table}"`);
          for (const column of entry.columns) {
            // A quoted column, or an alias-qualified bare one, names the secret column.
            if (new RegExp(`"${column}"`).test(text) && column !== "config") leaks.push(`${relative(ROOT, file)}: "${entry.table}"."${column}"`);
            if (alias && new RegExp(`\\b${alias}\\.${column}\\b`).test(text)) leaks.push(`${relative(ROOT, file)}: ${alias}.${column} on "${entry.table}"`);
          }
        }
      }
    }
    expect(leaks).toEqual([]);
  });

  it("the guard itself flags a query that would export a secret column", () => {
    const sample = `select u.name, u."mfaSecret" from "User" u`;
    const entry = SECRET_LOCATIONS.find((item) => item.table === "User")!;
    expect(new RegExp(`"${entry.columns[0]}"`).test(sample)).toBe(true);
  });
});
