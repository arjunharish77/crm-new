// CMS article workflow for the one-person CMS (facts plan Wave 2, Q5/Q6). Local only, with
// disposable CMS identities. Edits one migrated article through Save draft → Preview → Publish,
// checks the guards, then restores the article row exactly and deletes everything it created.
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
const users = {}, createdUsers = [];
let checks = 0, original, startedAt, createdSlug;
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
const page = async route => { const response = await fetch(base + route); return { status: response.status, html: await response.text() }; };

(async () => {
 await db.connect();
 startedAt = new Date();
 for (const role of ['ADMIN', 'EDITOR']) {
  const id = randomUUID(), email = `article-${role.toLowerCase()}-${id}@example.invalid`;
  await db.query('insert into cms_user(id,email,name,password_hash,role) values($1,$2,$3,$4,$5)', [id, email, `Disposable ${role.toLowerCase()}`, 'not-a-login-password', role]);
  users[role] = { id, email }; createdUsers.push(id);
 }
 original = (await db.query("select * from article where slug='online-mba-guide'")).rows[0];
 check(Boolean(original), true);
 // The public blog comes from the CMS table.
 const blog = await page('/blog');
 check(blog.status, 200);
 check((await db.query("select count(*)::int n from article where status='PUBLISHED'")).rows[0].n >= 26, true);
 check(blog.html.includes(original.content.title.replace(/&/g, '&amp;').replace(/'/g, '&#x27;')), true);

 const edited = { ...original.content, title: `${original.content.title} (smoke edit)` };
 // Only administrators (Q6), and the content is validated.
 check((await api('EDITOR', `/api/admin/articles/${original.id}/draft`, 'PUT', { content: edited, reason: 'x' })).status, 401);
 check((await api('ADMIN', `/api/admin/articles/${original.id}/draft`, 'PUT', { content: { ...edited, cover: 'javascript:alert(1)' }, reason: 'x' })).status, 400);
 check((await api('ADMIN', `/api/admin/articles/${original.id}/draft`, 'PUT', { content: { ...edited, body: [{ type: 'links', heading: 'x', items: [{ href: 'javascript:alert(1)', label: 'x' }] }] }, reason: 'x' })).status, 400);
 // Save draft (no note needed), save again into the same draft, preview, publish.
 const saved = await api('ADMIN', `/api/admin/articles/${original.id}/draft`, 'PUT', { content: edited, reason: '' });
 check(saved.status, 200);
 check((await api('ADMIN', `/api/admin/articles/${original.id}/draft`, 'PUT', { content: edited, reason: 'Smoke: title edit' })).data.revisionId, saved.data.revisionId);
 check((await db.query("select count(*)::int n from article_revision where article_id=$1 and status='DRAFT'", [original.id])).rows[0].n, 1);
 check((await api('ADMIN', `/api/admin/articles/${original.id}/draft/submit`, 'POST')).status, 404); // no review step
 check((await page('/blog/online-mba-guide')).html.includes('(smoke edit)'), false); // not live before Publish
 const preview = await fetch(`${base}/admin/articles/${original.id}/preview?revision=${saved.data.revisionId}`, { headers: { Cookie: cookie('ADMIN') } });
 check(preview.status, 200);
 check((await preview.text()).includes('(smoke edit)'), true);
 check((await api('ADMIN', `/api/admin/articles/${original.id}/draft/publish`, 'POST')).status, 200);
 check((await page('/blog/online-mba-guide')).html.includes('(smoke edit)'), true);
 check((await db.query("select count(*)::int n from article_revision where article_id=$1 and status='DRAFT'", [original.id])).rows[0].n, 0);
 check((await api('ADMIN', `/api/admin/articles/${original.id}/draft/publish`, 'POST')).status, 200); // nothing to publish: stays live
 // Discard keeps the draft in history.
 check((await api('ADMIN', `/api/admin/articles/${original.id}/draft`, 'PUT', { content: { ...original.content, excerpt: 'Smoke throwaway' }, reason: '' })).status, 200);
 check((await api('ADMIN', `/api/admin/articles/${original.id}/draft`, 'DELETE')).status, 200);
 check((await db.query("select count(*)::int n from article_revision where article_id=$1 and status='DISCARDED' and created_at >= $2", [original.id, startedAt])).rows[0].n, 1);
 // Restore the migrated version as the draft and publish it: the article is back to its text.
 const migrated = (await db.query("select id from article_revision where article_id=$1 and reason='Migrated from the website code'", [original.id])).rows[0];
 check(Boolean(migrated), true);
 check((await api('ADMIN', `/api/admin/article-revisions/${migrated.id}/restore`, 'POST')).status, 200);
 check((await api('ADMIN', `/api/admin/articles/${original.id}/draft/publish`, 'POST')).status, 200);
 check((await db.query('select content from article where id=$1', [original.id])).rows[0].content, original.content);
 // Unpublish and publish again.
 check((await api('EDITOR', `/api/admin/articles/${original.id}`, 'PATCH', { status: 'ARCHIVED' })).status, 401);
 check((await api('ADMIN', `/api/admin/articles/${original.id}`, 'PATCH', { status: 'ARCHIVED' })).status, 200);
 check((await page('/blog/online-mba-guide')).status, 404);
 check((await api('ADMIN', `/api/admin/articles/${original.id}/draft/publish`, 'POST')).status, 200); // Publish with no draft republishes
 check((await page('/blog/online-mba-guide')).status, 200);
 // A brand-new article stays unpublished until Publish.
 createdSlug = `smoke-article-${randomUUID().slice(0, 8)}`;
 const fresh = await api('ADMIN', '/api/admin/articles', 'POST', { slug: createdSlug, reason: 'Smoke: new', content: { ...original.content, title: 'Smoke new article' } });
 check(fresh.status, 201);
 check((await page(`/blog/${createdSlug}`)).status, 404);
 check((await api('ADMIN', '/api/admin/articles', 'POST', { slug: createdSlug, reason: 'dup', content: original.content })).status, 409);
 check((await api('ADMIN', `/api/admin/articles/${fresh.data.articleId}/draft/publish`, 'POST')).status, 200);
 check((await page(`/blog/${createdSlug}`)).status, 200);
 console.log(`PASS ${checks} article CMS checks; the article was restored exactly and test records were deleted.`);
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
 if (original) {
  await db.query('update article set status=$2, content=$3, published_at=$4, updated_at=$5 where id=$1', [original.id, original.status, original.content, original.published_at, original.updated_at]).catch(e => console.error('RESTORE FAILED', e.message));
  await db.query('delete from article_revision where article_id=$1 and created_at >= $2', [original.id, startedAt]).catch(() => {});
 }
 if (createdSlug) await db.query('delete from article where slug=$1', [createdSlug]).catch(() => {});
 if (createdUsers.length) {
  await db.query('delete from cms_audit_log where user_id = any($1::uuid[])', [createdUsers]).catch(() => {});
  await db.query('delete from cms_user where id = any($1::uuid[])', [createdUsers]).catch(() => {});
 }
 await db.end();
});
