/**
 * Builds the workspace the help centre's pictures are taken from: "Demo Institute", with only made-up names,
 * phone numbers of the 1234567890 kind and example.com emails (owner, 27 Dec 2026).
 *   npx tsx scripts/help/demo.ts            build it
 *   npx tsx scripts/help/demo.ts --reset    build it again from the start
 *   npx tsx scripts/help/demo.ts --portals  only adds what demo-portals-more.ts has to a workspace that is there
 * Local only: it refuses to run unless both database addresses are the throwaway database crm_help on this computer.
 * Nothing is ever sent: no worker runs on that database, and every connection in it is made up.
 */
import { createRequire } from "module";
import { closePool } from "../../src/lib/db/pool";
import { isLocalDatabase } from "../demo/config";
import { buildDemoWorkspace } from "../demo/build";
import { addHelpExtras } from "./demo-extras";
import { addPortalsMore } from "./demo-portals-more";
import { HELP_DATABASE, HELP_PASSWORD, HELP_WORKSPACE, REPLACE } from "./demo-names";

const require = createRequire(import.meta.url);
const d = require("../db-utils.js");

/** Rewrites every text and JSON column of the throwaway database. Triggers are off for this one session. */
async function replaceEverywhere(directUrl: string) {
    const { Client } = require("pg");
    const client = new Client({ connectionString: directUrl });
    await client.connect();
    try {
        await client.query("set session_replication_role = replica");
        const tables: Array<{ table_name: string; columns: Array<{ name: string; type: string }> }> = (await client.query(
            `select c.table_name, json_agg(json_build_object('name', c.column_name, 'type', c.udt_name)) as columns
               from information_schema.columns c join information_schema.tables t using (table_schema, table_name)
              where c.table_schema = 'public' and t.table_type = 'BASE TABLE' and c.is_generated = 'NEVER' and c.udt_name in ('text', 'varchar', 'jsonb', 'json', '_text')
              group by c.table_name`)).rows;
        const pattern = REPLACE.map(([from]) => from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
        for (const { table_name: table, columns } of tables) {
            for (const { name, type } of columns) {
                const expression = REPLACE.reduce((inner, _, n) => `replace(${inner}, $${n * 2 + 2}, $${n * 2 + 3})`, `"${name}"::text`);
                await client.query(`update public."${table}" set "${name}" = (${expression})::${type === "_text" ? "text[]" : type} where "${name}"::text ~ $1`, [pattern, ...REPLACE.flat()]);
            }
        }
        // "Call Demo about MBA fees" → "Call Demo Student 12 about MBA fees".
        for (const [table, column] of [["Task", "title"], ["Activity", "notes"]] as const) {
            await client.query(
                `update public."${table}" t set "${column}" = regexp_replace(t."${column}", '\\mDemo\\M(?! (Student|Institute|Partner))', l.name, 'g')
                   from public."Lead" l where l.id::text = t."leadId"::text and t."${column}" ~ '\\mDemo\\M'`);
        }
    } finally { await client.end(); }
}

async function main() {
    const urls: string[] = [d.appDatabaseUrl(), d.directDatabaseUrl()];
    if (!urls.every((url) => isLocalDatabase(url) && new URL(url).pathname === `/${HELP_DATABASE}`)) throw new Error(`Only runs on the database ${HELP_DATABASE} on this computer.`);
    const started = Date.now();
    const log = (line: string) => console.log(line);
    if (process.argv.includes("--portals")) { await addPortalsMore(); return log(`The portals are ready (${Math.round((Date.now() - started) / 1000)} s)`); }
    const args = { reset: process.argv.includes("--reset"), confirmProduction: false, size: "full" as const };
    const result = await buildDemoWorkspace(HELP_WORKSPACE, args, HELP_PASSWORD, d.directDatabaseUrl(), log);
    log("WhatsApp, voice bot, calls, AI apps, branding…");
    await addHelpExtras(result.people);
    log("Names…");
    await replaceEverywhere(d.directDatabaseUrl());
    log(`Demo Institute is ready: ${Object.entries(result.counts).map(([key, value]) => `${value} ${key}`).join(" · ")} (${Math.round((Date.now() - started) / 1000)} s)`);
}

let exitCode = 0;
main()
    .catch((error) => { exitCode = 1; console.error(error instanceof Error ? error.stack : error); })
    .finally(async () => { await closePool().catch(() => undefined); process.exit(exitCode); });
