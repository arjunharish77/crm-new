import { createRequire } from "module";
import { deletePrivateFile, resolveLocalStoragePath, storageRoot } from "../../src/lib/storage/file-storage";
import { DemoSafetyError, type DemoWorkspace } from "./config";

const require = createRequire(import.meta.url);
const { Client } = require("pg") as typeof import("pg");

export type FkColumn = { table: string; column: string; nullable: boolean; refTable: string };
export function quoteIdent(name: string): string {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`Unsafe identifier: ${name}`);
    return `"${name}"`;
}
export function nullifyStatements(fks: FkColumn[], tenantTables: Set<string>): string[] {
    return fks
        .filter((fk) => fk.nullable && fk.column !== "tenantId" && tenantTables.has(fk.table) && tenantTables.has(fk.refTable))
        .map((fk) => `update ${quoteIdent(fk.table)} set ${quoteIdent(fk.column)} = null where "tenantId"::text = $1 and ${quoteIdent(fk.column)} is not null`);
}
export const APPEND_ONLY_LEDGERS: ReadonlyArray<{ table: string; trigger: string }> = [
    { table: "CommissionLedger", trigger: "commission_ledger_no_update" },
    { table: "GamificationPointsLedger", trigger: "gamification_points_ledger_no_update" },
];

// Their rows can't be deleted one by one at all (migration 0222); they go with the workspace itself.
export const GOES_WITH_WORKSPACE = /^Portal([A-Z]|$)/;

const FK_SQL = `select kcu.table_name as "table", kcu.column_name as "column", (c.is_nullable = 'YES') as nullable, ccu.table_name as "refTable"
  from information_schema.table_constraints tc
  join information_schema.key_column_usage kcu on kcu.constraint_name = tc.constraint_name and kcu.table_schema = tc.table_schema
  join information_schema.constraint_column_usage ccu on ccu.constraint_name = tc.constraint_name and ccu.table_schema = tc.table_schema
  join information_schema.columns c on c.table_schema = kcu.table_schema and c.table_name = kcu.table_name and c.column_name = kcu.column_name
  where tc.constraint_type = 'FOREIGN KEY' and tc.table_schema = 'public'`;

// Removes the demo workspace and everything in it -- and nothing else.
// `directUrl` must be the tables' owner: the append-only ledgers' triggers are disabled for a moment,
// which only the owner (or a superuser) may do. After the restricted-login release (phase B B2-6) the
// app login isn't the owner any more, so on the VPS run the reset through the `migrate` compose
// service, whose DIRECT_DATABASE_URL is the owner login from .env.db-admin
// (docs/runbooks/RESTRICTED_LOGIN_RELEASE.md, "What changes for other work").
export async function wipeDemoWorkspace(directUrl: string, workspace: DemoWorkspace, log: (line: string) => void = () => undefined): Promise<{ wiped: boolean; rows: number; files: number }> {
    const client = new Client({ connectionString: directUrl });
    await client.connect();
    try {
        const tenant = (await client.query(`select id, name from "Tenant" where id = $1`, [workspace.id])).rows[0];
        if (!tenant) { log("No demo workspace to wipe."); return { wiped: false, rows: 0, files: 0 }; }
        if (tenant.name !== workspace.name) throw new DemoSafetyError(`Workspace ${workspace.id} is named "${tenant.name}", not "${workspace.name}". Refusing to delete it.`);

        const files = (await client.query(`select "storageKey" from "FileObject" where "tenantId" = $1 and "storageDriver" = 'local'`, [workspace.id])).rows.map((row) => row.storageKey as string);

        let rows = 0;
        for (const ledger of APPEND_ONLY_LEDGERS) {
            const exists = (await client.query(`select 1 from information_schema.tables where table_schema = 'public' and table_name = $1`, [ledger.table])).rowCount;
            if (!exists) continue;
            await client.query("begin");
            try {
                await client.query(`alter table ${quoteIdent(ledger.table)} disable trigger ${quoteIdent(ledger.trigger)}`);
                try {
                    rows += (await client.query(`delete from ${quoteIdent(ledger.table)} where "tenantId"::text = $1`, [workspace.id])).rowCount ?? 0;
                } finally {
                    // Inside the transaction: if the delete failed the rollback undoes the disable too;
                    // if it succeeded the trigger is back on before commit.
                    await client.query(`alter table ${quoteIdent(ledger.table)} enable trigger ${quoteIdent(ledger.trigger)}`).catch(() => undefined);
                }
                await client.query("commit");
            } catch (error) { await client.query("rollback").catch(() => undefined); throw error; }
        }

        const tables = (await client.query(`select distinct table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId' and table_name <> 'Tenant'`)).rows.map((row) => row.table_name as string);
        const tenantTables = new Set(tables);
        const fks = (await client.query(FK_SQL)).rows as FkColumn[];
        const attempt = async (text: string, params: unknown[]) => {
            await client.query("savepoint demo_wipe");
            try { const result = await client.query(text, params); await client.query("release savepoint demo_wipe"); return result.rowCount ?? 0; }
            catch { await client.query("rollback to savepoint demo_wipe"); return -1; }
        };
        const remaining = async () => {
            const left: Array<[string, number]> = [];
            for (const table of tables) {
                const count = Number((await client.query(`select count(*)::int as n from ${quoteIdent(table)} where "tenantId"::text = $1`, [workspace.id])).rows[0].n);
                if (count) left.push([table, count]);
            }
            return left;
        };

        await client.query("begin");
        try {
            for (const statement of nullifyStatements(fks, tenantTables)) await attempt(statement, [workspace.id]);
            for (const table of ["UserSession", "PasswordHistory"]) {
                const deleted = await attempt(`delete from ${quoteIdent(table)} where "userId" in (select id from "User" where "tenantId" = $1)`, [workspace.id]);
                if (deleted > 0) rows += deleted;
            }
            for (let pass = 0; pass < 15; pass++) {
                let deletedThisPass = 0;
                for (const table of tables) {
                    const deleted = await attempt(`delete from ${quoteIdent(table)} where "tenantId"::text = $1`, [workspace.id]);
                    if (deleted > 0) deletedThisPass += deleted;
                }
                rows += deletedThisPass;
                if (!deletedThisPass) break;
            }
            const left = (await remaining()).filter(([table]) => !GOES_WITH_WORKSPACE.test(table));
            if (left.length) throw new Error(`Demo wipe stopped; the workspace's rows were kept (only its commission and points ledger rows were removed). Rows still referenced in: ${left.map(([table, count]) => `${table} (${count})`).join(", ")}`);
            await client.query(`delete from "Tenant" where id = $1`, [workspace.id]);
            await client.query("commit");
        } catch (error) { await client.query("rollback").catch(() => undefined); throw error; }

        // Files go only after the commit, only for this workspace's keys, never outside the storage root,
        // and never a key another workspace's file record still points at.
        const root = storageRoot();
        let removed = 0;
        for (const key of files) {
            try {
                if (resolveLocalStoragePath(key) === root) continue;
                const shared = (await client.query(`select 1 from "FileObject" where "storageKey" = $1 and "storageDriver" = 'local' limit 1`, [key])).rowCount;
                if (shared) continue;
                await deletePrivateFile(key);
                removed++;
            } catch { /* already gone, or outside the storage root */ }
        }
        log(`Wiped ${workspace.name}: ${rows} rows, ${removed} files.`);
        return { wiped: true, rows, files: removed };
    } finally {
        await client.end();
    }
}
