// Automatic CRM sending (facts plan Wave 3, Q11). Local only: the CRM is a fake HTTP server on
// 127.0.0.1, the CRM settings are restored exactly afterwards, and every test lead is deleted. No
// email is sent (the email code is inserted directly, as in contact-first-smoke).
const assert = require('node:assert/strict');
const http = require('node:http');
const { randomUUID, randomBytes, createHash } = require('node:crypto');
const path = require('node:path');
require('dotenv').config({ path: path.join(__dirname, '../.env'), quiet: true });
const { Client } = require('pg');
const base = process.env.UV_TEST_URL || 'http://localhost:3100';
const dbUrl = process.env.UNNATIVIDYA_DATABASE_URL;
if (!dbUrl || ![dbUrl, base].every(value => ['localhost', '127.0.0.1'].includes(new URL(value).hostname))) throw Error('Local endpoints required');
const db = new Client({ connectionString: dbUrl });
const leads = [];
let checks = 0, original, server;
const check = (actual, expected, message) => { assert.deepEqual(actual, expected, message); checks++; };
const testIp = `127.0.1.${Math.floor(Math.random() * 200) + 20}`;

// The fake CRM: answers with the queued statuses in order, then 201.
const received = [];
const replies = [];
function startCrm() {
  return new Promise(resolve => {
    server = http.createServer((request, response) => {
      let body = '';
      request.on('data', chunk => { body += chunk; });
      request.on('end', () => {
        received.push({ path: request.url, body: JSON.parse(body || '{}') });
        response.writeHead(replies.shift() || 201, { 'Content-Type': 'application/json' });
        response.end('{"id":"crm-1"}');
      });
    }).listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

async function newLead(label) {
  const submissionKey = randomUUID(), token = randomBytes(32).toString('hex');
  const call = async (route, method, body) => {
    const response = await fetch(base + route, { method, headers: { 'X-Forwarded-For': testIp, 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, Origin: base }, body: JSON.stringify(body) });
    return { status: response.status, data: await response.json().catch(() => ({})) };
  };
  const created = await call('/api/leads', 'POST', { submissionKey, name: `CRM auto ${label}`, email: `crm-auto-${submissionKey}@example.invalid`, phone: '+919999999999', consent: true, intent: 'local_smoke' });
  check(created.status, 201, `${label}: lead saved`);
  leads.push(created.data.leadId);
  return { id: created.data.leadId, call, saveStatus: created.data.crmSyncStatus };
}
async function verifyEmail(lead) {
  check((await lead.call(`/api/leads/${lead.id}`, 'PATCH', { coursePreference: 'Online MBA', university: '' })).status, 200);
  const row = (await db.query('select email from lead_capture where id=$1', [lead.id])).rows[0];
  const code = '4321';
  const hash = createHash('sha256').update(`${code}:${process.env.UNNATIVIDYA_SESSION_SECRET || 'dev-secret-change-me'}`).digest('hex');
  await db.query(`insert into otp_request(lead_capture_id,channel,purpose,target,otp_hash,expires_at,provider) values($1,'EMAIL','LEAD_VERIFY',$2,$3,now()+interval '10 minutes','local_test')`, [lead.id, row.email, hash]);
  check((await lead.call('/api/otp/verify', 'POST', { leadId: lead.id, otp: code })).status, 200);
}
const attempts = async id => (await db.query('select trigger_type, status, attempt_count, error_message, next_attempt_at from crm_sync_attempt where lead_capture_id=$1 order by created_at', [id])).rows;
const leadStatus = async id => (await db.query('select crm_sync_status from lead_capture where id=$1', [id])).rows[0].crm_sync_status;
const configure = values => db.query(`update crm_sync_config set is_enabled=$1, auto_push_trigger=$2, auto_push_enabled=($2<>'OFF'), api_base_url=$3, endpoint_path='/leads',
  http_method='POST', headers_template='{}'::jsonb, success_status_codes='{200,201}', retry_config=$4, push_only_after_consent=true, updated_at=now() where id=$5`,
  [values.enabled ?? true, values.trigger, values.url, { maxAttempts: 3, backoffMs: 5000 }, original.id]);

(async () => {
  await db.connect();
  original = (await db.query('select * from crm_sync_config order by created_at limit 1')).rows[0];
  const port = await startCrm();
  const crmUrl = `http://127.0.0.1:${port}`;
  // The worker reads the same database; load it only now so it uses this process's environment.
  const { processBatch } = require('./crm-sync-worker.js');

  // 1. After email verified (the default): saving doesn't send; verifying queues once.
  await configure({ trigger: 'AFTER_EMAIL_VERIFIED', url: crmUrl });
  const first = await newLead('verified');
  check(await attempts(first.id), [], 'nothing queued on save');
  await verifyEmail(first);
  check((await attempts(first.id)).map(row => [row.trigger_type, row.status]), [['AUTO', 'QUEUED']], 'queued after verification');
  check(await leadStatus(first.id), 'QUEUED');
  // A delivery failure is retried later, not dropped.
  replies.push(500);
  await processBatch();
  let rows = await attempts(first.id);
  check([rows[0].status, rows[0].attempt_count, Boolean(rows[0].next_attempt_at), /returned 500/.test(rows[0].error_message)], ['QUEUED', 1, true, true], 'retry scheduled after a 500');
  check(await processBatch(), 0, 'not retried before its time');
  await db.query("update crm_sync_attempt set next_attempt_at=now()-interval '1 second' where lead_capture_id=$1", [first.id]);
  await processBatch();
  rows = await attempts(first.id);
  check([rows[0].status, rows[0].attempt_count], ['SUCCESS', 2], 'delivered on the retry');
  check(await leadStatus(first.id), 'SUCCESS');
  check(received.at(-1).path, '/leads');
  check(received.at(-1).body.email.startsWith('crm-auto-'), true, 'the lead reached the CRM');
  // Verifying again never queues a second send.
  check((await first.call('/api/otp/verify', 'POST', { leadId: first.id, otp: '4321' })).status, 200);
  check((await attempts(first.id)).length, 1, 'no duplicate send');

  // 2. When contact details are saved: queued at once.
  await configure({ trigger: 'ON_SAVE', url: crmUrl });
  const second = await newLead('on save');
  check(second.saveStatus, 'QUEUED', 'the save response reports it queued');
  check((await attempts(second.id)).map(row => [row.trigger_type, row.status]), [['AUTO', 'QUEUED']]);
  await processBatch();
  check(await leadStatus(second.id), 'SUCCESS', 'delivered without email verification');

  // 3. Off: nothing is queued automatically.
  await configure({ trigger: 'OFF', url: crmUrl });
  const third = await newLead('off');
  await verifyEmail(third);
  check(await attempts(third.id), [], 'off sends nothing');

  // 4. A send that can never work fails at once (no endpoint), and isn't retried.
  await configure({ trigger: 'ON_SAVE', url: null });
  const fourth = await newLead('no endpoint');
  await processBatch();
  rows = await attempts(fourth.id);
  check([rows[0].status, /not configured/.test(rows[0].error_message), rows[0].next_attempt_at], ['FAILED', true, null], 'permanent failure is not retried');
  check(await leadStatus(fourth.id), 'FAILED');

  // 5. Sync switched off entirely: nothing is queued whatever the trigger.
  await configure({ enabled: false, trigger: 'ON_SAVE', url: crmUrl });
  const fifth = await newLead('sync off');
  check(await attempts(fifth.id), [], 'sync off sends nothing');
  console.log(`PASS ${checks} automatic CRM sending checks (after verification, on save, off, retry, permanent failure); settings restored, test leads deleted.`);
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  server?.close();
  try {
    if (original) await db.query(`update crm_sync_config set is_enabled=$1, auto_push_trigger=$2, auto_push_enabled=$3, api_base_url=$4, endpoint_path=$5, http_method=$6,
      headers_template=$7, success_status_codes=$8, retry_config=$9, push_only_after_consent=$10, updated_at=$11 where id=$12`,
      [original.is_enabled, original.auto_push_trigger, original.auto_push_enabled, original.api_base_url, original.endpoint_path, original.http_method,
        original.headers_template, original.success_status_codes, original.retry_config, original.push_only_after_consent, original.updated_at, original.id]);
    if (leads.length) await db.query('delete from lead_capture where id=any($1::uuid[])', [leads]);
  } finally { await db.end(); }
});
