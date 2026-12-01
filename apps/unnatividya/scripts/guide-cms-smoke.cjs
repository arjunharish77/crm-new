// Guides in the one-person CMS (Wave 5 C3; facts plan Wave 2, Q5/Q6). Local only, with disposable
// CMS identities. Edits one imported guide through Save draft → Preview → Publish, checks preview
// access, validation and the stale guard, then restores the guide row exactly and deletes every
// revision, audit row and identity the test created.
const assert = require('node:assert/strict');
const { randomUUID, createHmac } = require('node:crypto');
const path = require('node:path');
require('dotenv').config({ path: path.join(__dirname, '../.env'), quiet: true });
const { Client } = require('pg');
const base = process.env.UV_TEST_URL || 'http://localhost:3100';
const dbUrl = process.env.UNNATIVIDYA_DATABASE_URL;
if (!dbUrl || ![dbUrl, base].every(value => ['localhost', '127.0.0.1'].includes(new URL(value).hostname))) throw Error('Local endpoints required');
const db = new Client({ connectionString: dbUrl });
const secret = process.env.UNNATIVIDYA_SESSION_SECRET || 'dev-secret-change-me';
const PAGE = '/online-degree-guides/mca-eligibility';
const users = {}; let checks = 0, before, startedAt;
function check(value, expected) { assert.deepEqual(value, expected); checks++; }
function cookie(role) {
 const { id, email } = users[role]; const iat = Math.floor(Date.now() / 1000);
 const payload = Buffer.from(JSON.stringify({ userId: id, email, role, iat, exp: iat + 600 })).toString('base64url');
 return `uv_admin_session=${payload}.${createHmac('sha256', secret).update(payload).digest('base64url')}`;
}
async function api(role, route, method, body) {
 const response = await fetch(base + route, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie(role) }, body: body ? JSON.stringify(body) : undefined });
 return { status: response.status, data: await response.json().catch(() => ({})) };
}
const html = async (route, role) => { const response = await fetch(base + route, role ? { headers: { Cookie: cookie(role) } } : {}); return { status: response.status, text: await response.text() }; };

(async () => {
 await db.connect();
 startedAt = new Date();
 for (const role of ['ADMIN', 'EDITOR']) {
  const id = randomUUID(), email = `guide-${role.toLowerCase()}-${id}@example.invalid`;
  await db.query('insert into cms_user(id,email,name,password_hash,role) values($1,$2,$3,$4,$5)', [id, email, `Disposable ${role.toLowerCase()}`, 'not-a-login-password', role]);
  users[role] = { id, email };
 }
 before = (await db.query("select * from guide where kind='eligibility' and guide_key='mca'")).rows[0];
 check(Boolean(before), true);
 try {
  const id = before.id;
  // The admin list and page.
  check((await html('/admin/guides', 'ADMIN')).text.includes('MCA eligibility'), true);
  const adminPage = await html(`/admin/guides/${id}`, 'ADMIN');
  check([adminPage.status, adminPage.text.includes('Sikkim Manipal University')], [200, true]);
  const marker = 'Smoke: SMU MCA eligibility edited in the CMS.';
  const edited = { ...before.content, facts: before.content.facts.map(fact => fact.universityId === 'smu' ? { ...fact, fact: marker } : fact), lastReviewed: 'October 2026' };
  // Only administrators (Q6), and validation.
  check((await api('EDITOR', `/api/admin/guides/${id}/draft`, 'PUT', { content: edited, reason: 'x' })).status, 401);
  check((await api('ADMIN', `/api/admin/guides/${id}/draft`, 'PUT', { content: { ...edited, facts: edited.facts.slice(1) }, reason: 'x' })).data.error, 'Keep one entry for each university the guide covers.');
  check((await api('ADMIN', `/api/admin/guides/${id}/draft`, 'PUT', { content: { ...edited, sourceUrls: ['http://example.com/'] }, reason: 'x' })).status, 400);
  check((await api('ADMIN', `/api/admin/guides/${id}/draft`, 'PUT', { content: { ...edited, faqs: [] }, reason: 'x' })).status, 400);
  check((await api('ADMIN', `/api/admin/guides/${id}/draft`, 'PUT', { content: { ...edited, extra: 1 }, reason: 'x' })).status, 400);
  // Save draft: no note needed, and saving again updates the same draft.
  const saved = await api('ADMIN', `/api/admin/guides/${id}/draft`, 'PUT', { content: edited, reason: '' });
  check(saved.status, 200);
  const revisionId = saved.data.revisionId;
  check((await api('ADMIN', `/api/admin/guides/${id}/draft`, 'PUT', { content: edited, reason: 'Smoke: SMU fact' })).data.revisionId, revisionId);
  // Preview: administrators only, noindex, with a banner; everyone else sees the live guide.
  const preview = await html(`${PAGE}?preview=${revisionId}`, 'ADMIN');
  check([preview.text.includes(marker), preview.text.includes('Preview. This is not live'), /<meta name="robots" content="noindex/.test(preview.text)], [true, true, true]);
  for (const role of [undefined, 'EDITOR']) {
   const other = await html(`${PAGE}?preview=${revisionId}`, role);
   check([other.status, other.text.includes(marker), other.text.includes('Preview. This is not live')], [200, false, false]);
  }
  check((await html(`/online-degree-guides/mba-eligibility?preview=${revisionId}`, 'ADMIN')).text.includes(marker), false);
  check((await html(PAGE)).text.includes(marker), false);
  // Publish changes the live guide; the draft is gone.
  check((await api('EDITOR', `/api/admin/guides/${id}/draft/publish`, 'POST')).status, 401);
  check((await api('ADMIN', `/api/admin/guides/${id}/draft/publish`, 'POST')).status, 200);
  const live = await html(PAGE);
  check([live.text.includes(marker), /Last reviewed: (<!-- -->)?October 2026/.test(live.text)], [true, true]);
  check((await db.query("select count(*)::int n from guide_revision where guide_id=$1 and status='DRAFT'", [id])).rows[0].n, 0);
  check((await api('ADMIN', `/api/admin/guides/${id}/draft/publish`, 'POST')).status, 409); // nothing to publish
  // A draft whose base changed is refused at publish.
  check((await api('ADMIN', `/api/admin/guides/${id}/draft`, 'PUT', { content: { ...before.content, differentiatorNote: 'Smoke: stale draft' }, reason: '' })).status, 200);
  await db.query("update guide_revision set base_content=$2 where guide_id=$1 and status='DRAFT'", [id, before.content]);
  const stale = await api('ADMIN', `/api/admin/guides/${id}/draft/publish`, 'POST');
  check([stale.status, /changed after this draft was started/.test(stale.data.error)], [409, true]);
  // Discard keeps it in history.
  check((await api('ADMIN', `/api/admin/guides/${id}/draft`, 'DELETE')).status, 200);
  check((await db.query("select count(*)::int n from guide_revision where guide_id=$1 and status='DISCARDED' and created_at >= $2", [id, startedAt])).rows[0].n, 1);
  // History: restoring the migrated version makes it the draft, not live.
  const migrated = (await db.query("select id from guide_revision where guide_id=$1 and reason='Migrated from the website code'", [id])).rows[0].id;
  check((await api('ADMIN', `/api/admin/guide-revisions/${migrated}/restore`, 'POST')).status, 200);
  check((await html(PAGE)).text.includes(marker), true);
  check((await db.query("select count(*)::int n from guide_revision where guide_id=$1 and status='DRAFT'", [id])).rows[0].n, 1);
  check((await db.query("select count(*)::int n from cms_audit_log where user_id=$1 and action='GUIDE_REVISION_APPLIED'", [users.ADMIN.id])).rows[0].n, 1);
  console.log(`PASS ${checks} guide CMS checks; guide restored, disposable rows removed.`);
 } finally {
  if (before) {
   await db.query('update guide set content=$2, updated_at=$3 where id=$1', [before.id, before.content, before.updated_at]).catch(error => console.error('RESTORE FAILED', error.message));
   await db.query('delete from guide_revision where guide_id=$1 and created_at >= $2', [before.id, startedAt]).catch(() => {});
  }
  const ids = Object.values(users).map(user => user.id);
  await db.query('delete from cms_audit_log where user_id = any($1::uuid[])', [ids]).catch(() => {});
  await db.query('delete from cms_user where id = any($1::uuid[])', [ids]).catch(() => {});
  await db.end().catch(() => {});
 }
})().catch(error => { console.error(error); process.exitCode = 1; });
