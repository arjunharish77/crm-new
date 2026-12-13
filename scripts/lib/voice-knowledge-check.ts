// Generated fixture only. A local stand-in answers the voice-bot service calls; no provider,
// Claude call or real voice service is used. The voice bot is off for every real workspace.
// B20: knowledge indexing (processKnowledgeSource) replaces a source's passages in the source's own
// tenant scope, serialized per source/bot, so it works under restricted execution and two
// overlapping runs (daily refresh retry + a Refresh click) never leave duplicate passages.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { Client } from "pg";
import { processKnowledgeSource } from "../../src/lib/server/voice-bot-knowledge";

type Subject = { id: string; tenantId: string };
type Input = { target: Client; runtimeRole: string; a: Subject; b: Subject };

export async function auditVoiceKnowledge({ target, runtimeRole, a }: Input, strict = false) {
  assert.match(runtimeRole, /^comm_p0_runtime_[a-f0-9]+$/);
  assert.match((await target.query("select current_database() db")).rows[0].db, /^comm_p0_check_[a-f0-9]+$/);
  const flag = process.env.ENFORCE_TENANT_RLS;
  const saved = { url: process.env.VOICE_BOT_SERVICE_URL, secret: process.env.VOICE_BOT_SERVICE_SECRET };
  const issues: string[] = [];
  const bots: string[] = [];
  const one = async (sql: string, args: unknown[] = []) => (await target.query(sql, args)).rows[0];
  const embedding = Buffer.from(new Float32Array(8).fill(0.25).buffer).toString("base64");
  let prepareCalls = 0;
  const service: Server = createServer((request, response) => {
    let body = "";
    request.on("data", chunk => { body += chunk; });
    request.on("end", () => {
      if (request.url !== "/internal/knowledge/prepare") return void response.writeHead(404).end("{}");
      prepareCalls++;
      // Two passages per source, answered after a short delay so concurrent runs overlap.
      setTimeout(() => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        passages: [{ text: "Generated B20 passage one", language: "en", embedding }, { text: "Generated B20 passage two", language: "en", embedding }],
      })), 100);
    });
  });
  await new Promise<void>(resolve => service.listen(0, "127.0.0.1", () => resolve()));

  try {
    process.env.VOICE_BOT_SERVICE_URL = `http://127.0.0.1:${(service.address() as { port: number }).port}`;
    process.env.VOICE_BOT_SERVICE_SECRET = "generated-b20-fixture-secret-0123456789abcdef";
    for (const table of ["VoiceBot", "VoiceBotKnowledgeSource", "VoiceBotKnowledgeChunk"]) {
      if ((await one("select to_regclass($1) t", [`public."${table}"`])).t) await target.query(`grant select,insert,update,delete on "${table}" to "${runtimeRole}"`);
    }
    await target.query(`grant select on "Tenant" to "${runtimeRole}"`);
    // Fixture-only: widen the window between a run's passage writes and its commit.
    await target.query(`create or replace function comm_p0_b20_slow() returns trigger language plpgsql as $$ begin perform pg_sleep(0.15); return new; end $$;
      create trigger comm_p0_b20_slow before insert on "VoiceBotKnowledgeChunk" for each row execute function comm_p0_b20_slow()`);

    for (const enforcement of ["false", "true"]) {
      process.env.ENFORCE_TENANT_RLS = enforcement;
      const mode = enforcement === "true" ? "restricted" : "legacy";
      const bot = randomUUID(); bots.push(bot);
      await target.query(`insert into "VoiceBot" (id,"tenantId",name) values ($1,$2,$3)`, [bot, a.tenantId, `Generated B20 ${mode}`]);
      const newSource = async () => {
        const id = randomUUID();
        await target.query(`insert into "VoiceBotKnowledgeSource" (id,"tenantId","botId",kind,title,question,answer,status) values ($1,$2,$3,'QA','Generated B20','Q?','A.','PROCESSING')`, [id, a.tenantId, bot]);
        return id;
      };
      const state = async (id: string) => one(`select s.status, s.error, s."chunkCount", (select count(*)::int from "VoiceBotKnowledgeChunk" c where c."sourceId"=s.id) as chunks from "VoiceBotKnowledgeSource" s where s.id=$1`, [id]);

      // One run, started by the worker with no ambient scope (as refreshDueKnowledge does).
      const single = await newSource();
      await processKnowledgeSource(a.tenantId, single);
      const after = await state(single);
      if (after.status !== "READY" || after.chunks !== 2) issues.push(`${mode}: indexing one source ended ${after.status} with ${after.chunks} passages${after.error ? ` (${String(after.error).slice(0, 100)})` : ""}, expected READY with 2.`);

      // Two overlapping runs for the same source must leave one set of passages.
      const raced = await newSource();
      await Promise.all([processKnowledgeSource(a.tenantId, raced), processKnowledgeSource(a.tenantId, raced)]);
      const racedState = await state(raced);
      if (racedState.status === "READY" && racedState.chunks !== 2) issues.push(`${mode}: two overlapping runs left ${racedState.chunks} passages for one source (expected 2; chunkCount says ${racedState.chunkCount}).`);
      if (racedState.status !== "READY") issues.push(`${mode}: overlapping runs ended ${racedState.status}${racedState.error ? ` (${String(racedState.error).slice(0, 100)})` : ""}.`);

      // Exact tenant: a source ID with the wrong tenant does nothing.
      const before = JSON.stringify(await state(single));
      await processKnowledgeSource(randomUUID(), single);
      if (JSON.stringify(await state(single)) !== before) issues.push(`${mode}: a run with the wrong tenant changed the source.`);
    }
  } finally {
    await target.query("rollback").catch(() => undefined);
    await target.query('drop trigger if exists comm_p0_b20_slow on "VoiceBotKnowledgeChunk"; drop function if exists comm_p0_b20_slow()');
    await target.query('delete from "VoiceBot" where id=any($1)', [bots]); // cascades sources and passages
    await new Promise<void>(resolve => service.close(() => resolve()));
    for (const [key, value] of [["VOICE_BOT_SERVICE_URL", saved.url], ["VOICE_BOT_SERVICE_SECRET", saved.secret]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    if (flag === undefined) delete process.env.ENFORCE_TENANT_RLS; else process.env.ENFORCE_TENANT_RLS = flag;
  }
  assert.ok(prepareCalls > 0, "The stand-in voice service must have been called");
  if (strict) {
    assert.deepEqual(issues, [], `B20 voice-bot knowledge indexing:\n- ${issues.join("\n- ")}`);
    console.log("PASS: B20 voice-bot knowledge indexing replaces passages in the source's exact tenant scope under restricted and legacy execution, serializes overlapping runs (one passage set) and ignores a wrong tenant. Stand-in service only; voice bot remains off.");
  }
  return issues.length
    ? { passed: [] as string[], findings: [{ id: "B20", boundary: "Voice-bot knowledge indexing scope and overlap", observed: issues.join(" ") }] }
    : { passed: ["B20 voice-bot knowledge indexing is tenant-scoped and serialized in both runtime modes."], findings: [] };
}

export async function checkVoiceKnowledge(input: Input) { await auditVoiceKnowledge(input, true); }
