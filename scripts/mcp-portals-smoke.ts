/**
 * Local-only real-database check of the portal tools for AI apps (30 Dec 2026, docs/crm/modules/mcp.md): a person of
 * a temporary workspace builds a whole portal through real requests, as Claude sends them: theme, header with a menu,
 * a home page, a campaign page, a form of several steps and a translation, with the mistakes an AI app makes on the
 * way. Then a preview, staging, versions, Undo in the CRM, and who may not do any of it. Nothing is sent and no
 * outside address is called. Temporary workspaces and files, removed afterwards. Run: tsx scripts/mcp-portals-smoke.ts
 */
import { randomUUID } from "crypto";
import Redis from "ioredis";
import assert from "node:assert/strict";
import sharp from "sharp";
import { getActingUserById } from "../src/lib/server/acting-user";
import { createAgent } from "../src/lib/server/mcp/agents";
import { MAX_ANSWER_CHARACTERS } from "../src/lib/server/mcp/run-tool";
import { listAiChanges, openAiChange, undoAiChanges } from "../src/lib/server/mcp/undo";
import { updateMcpWorkspaceSettings } from "../src/lib/server/mcp/settings";
import { addPictureFromAddress, openLink, uploadThroughLink } from "../src/lib/server/portals/assets";
import { getPortal, publishPortal, saveDraft } from "../src/lib/server/portals/store";
import { showPreview } from "../src/lib/server/portals/render";
import { deletePrivateFile } from "../src/lib/storage/file-storage";
import { cleanPortalCss } from "../src/lib/portals/custom-css";
import { MCP_DEFAULT_CEILINGS } from "../src/lib/mcp/limits";
import { portalsModule } from "../src/mcp/modules/portals";
import { as, connect, localPool, mcpFixtures, rpc, tool, type Person } from "./lib/mcp-smoke";

const NAMES = portalsModule.tools.map((entry) => entry.name), READS = portalsModule.tools.filter((entry) => entry.level === "read").map((entry) => entry.name);

async function main() {
  const pool = localPool(), q = (sql: string, args: unknown[] = []) => pool.query(sql, args), make = mcpFixtures(q);
  const redis = process.env.REDIS_URL ? new Redis(process.env.REDIS_URL) : null;
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const sizes: Array<[string, number]> = [];
  try {
    const [tenantId, other, without] = [await make.workspace("MCP portals"), await make.workspace("MCP portals other"), await make.workspace("MCP portals off")];
    const turnOn = async (tenant: string, keys: string[]) => { for (const key of keys) await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, $3, 'ENABLED') on conflict ("tenantId", "moduleKey") do update set status = excluded.status`, [randomUUID(), tenant, key]); };
    await turnOn(tenantId, ["PORTALS", "PRODUCT_CATALOG"]); await turnOn(other, ["PORTALS"]);
    await q(`update "TenantModuleEntitlement" set status = 'DISABLED' where "tenantId" = $1 and "moduleKey" = 'PORTALS'`, [without]);
    if (!(await q(`select 1 from "TenantModuleEntitlement" where "tenantId" = $1 and "moduleKey" = 'PORTALS'`, [without])).rows.length) await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'PORTALS', 'DISABLED')`, [randomUUID(), without]);
    const [admin, stranger, outsider] = [await make.admin(tenantId), await make.admin(other), await make.admin(without)];
    const role = (portals?: string) => ({ recordAccess: "OWN", modules: { leads: "full", ...(portals ? { portals } : {}) } });
    const [builder, reader, silent, looker] = [await make.person(tenantId, "builder", role("write")), await make.person(tenantId, "reader", role("read")), await make.person(tenantId, "silent", role()), await make.person(tenantId, "looker", role("full"))];
    await make.open(admin, [admin, builder, reader, silent], "CHANGE", { changesEnabled: true });
    await as(admin, async () => { const { setMcpUserAccess } = await import("../src/lib/server/mcp/settings"); await setMcpUserAccess(admin, { userIds: [looker.id], level: "READ" }); });
    await as(admin, () => updateMcpWorkspaceSettings(admin, { limits: { PERSON: { requestsPerMinute: MCP_DEFAULT_CEILINGS.requestsPerMinute, changesPerDay: MCP_DEFAULT_CEILINGS.changesPerDay } } }));
    await make.open(stranger, [stranger], "CHANGE", { changesEnabled: true }); await make.open(outsider, [outsider], "CHANGE", { changesEnabled: true });
    // The catalogue and two fields of the lead, one of them hidden from the builder.
    const [catalog, university, program, intake, visible, hidden, template] = Array.from({ length: 7 }, () => randomUUID());
    await q(`insert into "ProductCatalog" (id, "tenantId", name) values ($1, $2, 'Catalogue')`, [catalog, tenantId]);
    await q(`insert into "University" (id, "tenantId", "catalogId", name) values ($1, $2, $3, 'City University')`, [university, tenantId, catalog]);
    await q(`insert into "Program" (id, "tenantId", "universityId", name, "durationMonths") values ($1, $2, $3, 'BBA', 36)`, [program, tenantId, university]);
    await q(`insert into "Intake" (id, "tenantId", "programId", name) values ($1, $2, $3, 'July')`, [intake, tenantId, program]);
    await q(`insert into "ApplicationStage" (id, "tenantId", "programId", name, "order") values ($1, $2, $3, 'Under review', 1)`, [randomUUID(), tenantId, program]);
    for (const [id, key] of [[visible, "city"], [hidden, "budget"]]) await q(`insert into "FieldDefinition" (id, "tenantId", "objectId", key, label, type, "isCustom", "isActive", "updatedAt") values ($1, $2, $3, $4, $4, 'TEXT', true, true, now())`, [id, tenantId, make.of(tenantId).objects.lead, key]);
    await q(`insert into "PermissionTemplate" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Portals', $3, now())`, [template, tenantId, JSON.stringify({ fieldPermissions: { lead: { budget: "hidden" } } })]);
    await q(`update "User" set "permissionTemplateId" = $2 where id = $1`, [builder.id, template]);

    const pass = (await connect(builder)).pass;
    const clear = async () => { const keys = await redis?.keys(`ratelimit:mcp:*`) ?? []; if (keys.length) await redis!.del(...keys); };
    const asking = (key: string) => async (name: string, args: Record<string, unknown> = {}) => { let answer = await tool(key, name, args); if (answer.status === 429) { await clear(); answer = await tool(key, name, args); } if (answer.ok) sizes.push([args.part ? `${name} ${args.part}` : args.what ? `${name} ${args.what}` : name, answer.text.length]); return answer; };
    const ask = asking(pass);
    const good = async (name: string, args: Record<string, unknown> = {}) => { const answer = await ask(name, args); assert.ok(answer.ok, `${name}: ${answer.text}`); checks++; return answer.data; };
    const refused = async (name: string, args: Record<string, unknown>, pattern: RegExp, label: string) => { const answer = await ask(name, args); assert.ok(!answer.ok, `${label}: it was done`); assert.match(answer.text, pattern, label); checks++; return answer.text; };

    // ---- What the person is offered, and what others are
    const offered = async (who: Person) => { const key = (await connect(who)).pass; return ((await rpc(key, "tools/list")).json.result.tools as Array<{ name: string }>).map((entry) => entry.name).filter((name) => NAMES.includes(name)).sort(); };
    equal(await offered(builder), NAMES.filter((name) => name !== "change_portal_texts").sort(), "somebody who may build has every tool but the one for full access");
    equal(await offered(admin), [...NAMES].sort(), "an admin has all of them");
    equal(await offered(reader), [...READS].sort(), "a role that only reads has the reading tools");
    equal(await offered(looker), [...READS].sort(), "so has somebody whose AI app may only read");
    equal(await offered(silent), [], "a role that says nothing about portals has none");
    equal(await offered(outsider), [], "a workspace without Portals has none");
    const annotations = ((await rpc(pass, "tools/list")).json.result.tools as any[]).filter((entry) => NAMES.includes(entry.name));
    check(annotations.every((entry) => entry.annotations.readOnlyHint === READS.includes(entry.name) && entry.annotations.openWorldHint === (entry.name === "add_portal_picture")), "each says whether it reads, changes or reaches out");
    const prompts = (await rpc(pass, "prompts/list")).json.result.prompts as Array<{ name: string }>;
    check(prompts.some((prompt) => prompt.name === "build_a_portal"), "the prompt is there");
    check((await rpc(pass, "prompts/get", { name: "build_a_portal", arguments: { about: "MBA admissions" } })).json.result.messages[0].content.text.includes("MBA admissions"), "and says what the person wrote");

    // ---- Reading the kit
    for (const part of ["overview", "advice", "edits", "layout", "content", "crm", "signed_in", "site", "style", "theme", "forms", "links", "icons", "choices"]) await good("get_portal_kit", { part });
    const choices = await good("get_portal_kit", { part: "choices", search: "bba" });
    equal([choices.programmes[0].id, choices.programmes[0].intakes[0].id], [program, intake], "the workspace's programme with its intake");
    equal(choices.leadFields.map((field: any) => field.mapTo), ["lead.custom.city"], "a hidden lead field isn't named");
    check(!/address|@/.test(JSON.stringify(choices.ready)), "no sender's address");

    // ---- A new portal, then its look
    equal((await good("list_portals")).portals, [], "no portal yet");
    const made = await good("create_portal", { name: "Example College", kind: "education", look: "campus" });
    const portalId: string = made.id; let revision: number = made.revision;
    const edit = async (...edits: Array<Record<string, unknown>>) => { const answer = await good("edit_portal", { portalId, revision, edits }); revision = answer.revision; return answer; };
    const wrong = (edits: Array<Record<string, unknown>>, pattern: RegExp, label: string, at = revision) => refused("edit_portal", { portalId, revision: at, edits }, pattern, label);
    const overview = await good("get_portal", { portalId });
    check(overview.pages.length === 10 && overview.forms.length === 2 && overview.live === null, "a complete simple portal, live nowhere");
    const home: string = overview.pages.find((page: any) => page.path === "/").id, privacy: string = overview.pages.find((page: any) => page.path === "/privacy").id, application: string = overview.forms.find((form: any) => form.purpose === "SUBMISSION").id, enquiry: string = overview.forms.find((form: any) => form.purpose === "ENQUIRY").id;
    const problems = (await good("check_portal", { portalId })).mustFix.map((entry: any) => entry.problem);
    check(problems.some((text: string) => /privacy/.test(text)), "the privacy notice still has to be written");
    let answer = await edit({ do: "theme", set: { colors: { primary: "#7a1f3d", onPrimary: "#ffffff" }, headingFont: "serif", buttons: { radius: 24 } } }, { do: "site", title: "Example College", description: "Apply online." });
    equal(answer.changed.also, ["theme", "site details"], "it says what changed");

    // ---- Mistakes on the way, each refused in words that help, with nothing saved
    const before = await good("get_portal", { portalId });
    await wrong([{ do: "add_blocks", pageId: home, blocks: [{ type: "herobanner" }] }], /there is no block type "herobanner"\. .*The types: section/, "an unknown block");
    await wrong([{ do: "add_blocks", pageId: home, at: 0, blocks: [{ type: "section", children: [{ type: "heading", props: { text: "Hi", size: "big" } }] }] }], /block 1 > section > 1 > heading: there is no setting "size"\. It takes: text, level, looksLike/, "a wrong setting");
    await wrong([{ do: "add_blocks", pageId: home, blocks: [{ type: "tabs", children: [{ type: "heading", props: { text: "x" } }] }] }], /"tabs" only holds panel/, "a block in the wrong place");
    await wrong([{ do: "remove_page", pageId: home }], /first page everyone sees/, "the first page has to stay");
    await wrong([{ do: "add_page", page: { title: "Sign in", path: "api/x" } }], /used by the portal itself/, "an address the portal uses");
    await wrong([{ do: "theme", set: { spacing: 9 } }], /at revision \d+ now/, "a revision from before", revision - 1);
    await wrong([{ do: "change_form", formId: application, set: { steps: [{ title: "You", fields: [{ key: "x", type: "text", label: "x", mapTo: "lead.custom.budget" }] }] } }], /can't go to "lead\.custom\.budget"/, "a field that is hidden from this person");
    await refused("edit_portal", { portalId, revision, edits: [{ do: "publish_live" }] }, /Check edits/, "a change that doesn't exist");
    await refused("edit_portal", { portalId, revision, edits: [{ do: "change_block", blockId: "x", props: { text: "Call [number hidden]" } }] }, /hidden from you/, "a text with a hidden part isn't saved");
    const after = await good("get_portal", { portalId });
    equal([after.revision, after.pages], [before.revision, before.pages], "none of it was saved");

    // ---- Pictures
    const png = await sharp({ create: { width: 640, height: 320, channels: 3, background: "#7a1f3d" } }).png().toBuffer();
    const said = new Set<string>();
    for (const url of ["https://127.0.0.1/logo.png", "https://169.254.169.254/latest/meta-data", "https://localhost/logo.png", "https://[::1]/a.png", "https://10.0.0.8/a.png"]) said.add(await refused("add_portal_picture", { portalId, url }, /couldn't be fetched/, `not ${url}`));
    equal(said.size, 1, "an internal address always reads the same");
    for (const url of ["http://example.com/logo.png", "https://me:x@example.com/logo.png", "https://example.com:8443/logo.png", "file:///etc/hosts"]) await refused("add_portal_picture", { portalId, url }, /plain https/, `not ${url}`);
    const user = await getActingUserById(builder.id) as any;
    const fetched = (bytes: Buffer, ok = true) => async () => ({ status: ok ? 200 : 404, ok, headers: new Headers(), bytes, finalUrl: "" });
    const hero = await as(builder, () => addPictureFromAddress(user, portalId, { url: "https://example.com/pictures/campus%20view.png", alt: "The campus" }, fetched(png)));
    check(hero.contentType === "image/webp" && hero.name.startsWith("campus") && hero.width === 640, "a public picture is drawn again and kept");
    for (const [bytes, name] of [[Buffer.from("<svg xmlns=\"http://www.w3.org/2000/svg\"><script>1</script></svg>"), "an SVG"], [Buffer.from("<html></html>"), "a web page"]] as const) { await assert.rejects(as(builder, () => addPictureFromAddress(user, portalId, { url: "https://example.com/a.png" }, fetched(bytes))), /can't be read/, name); checks++; }
    const ways = await good("make_portal_upload_link", { portalId }), uploadToken = String(ways.forAProgram.url).split("/").at(-1)!;
    const logo = await uploadThroughLink(uploadToken, { bytes: await sharp({ create: { width: 200, height: 60, channels: 3, background: "#ffffff" } }).png().toBuffer(), fileName: "logo.png", alt: "Example College" });
    const files = await good("list_portal_files", { portalId, search: "logo" });
    equal(files.files.map((file: any) => [file.id, file.usedInDraft]), [[logo.assetId, false]], "what the person uploaded is there by name");
    equal((await good("change_portal_file", { portalId, fileId: logo.assetId, alt: "The college's crest" })).file.alt, "The college's crest", "and can be described");

    // ---- Header, home page, campaign page, forms, links
    answer = await edit(
      { do: "add_part", part: { id: "top", name: "New header", node: { id: "top-band", type: "section", style: { base: { padding: { top: 12, bottom: 12 }, background: "background" } }, children: [{ id: "top-row", type: "row", style: { base: { justify: "between", align: "center", gap: 24 } }, children: [{ id: "top-logo", type: "logo", props: { assetId: logo.assetId, height: 40 } }, { id: "top-menu", type: "menu" }, { type: "languageSwitch" }, { type: "accountButton" }] }] } } },
      { do: "header_footer", headerPartId: "top" },
      { do: "add_page", page: { id: "mba", title: "MBA open day", path: "mba", kind: "LANDING", description: "Meet the team.", sections: [
        { id: "mba-hero", type: "section", style: { base: { padding: { top: 96, bottom: 96 }, backgroundImage: { assetId: hero.id, overlay: "#101624", overlayOpacity: 0.6 } }, phone: { padding: { top: 48, bottom: 48 } } }, children: [{ id: "mba-title", type: "heading", props: { text: "Come to our open day", level: "1" }, style: { base: { color: "#ffffff", fontSize: 48 }, phone: { fontSize: 32 } } }] },
        { id: "mba-ask", type: "section", props: { anchor: "register" }, children: [{ type: "enquiryForm", props: { formId: enquiry } }] },
      ] } },
      { do: "change_page", pageId: home, set: { description: "Choose a programme and apply online.", sections: [
        { id: "hero", type: "section", style: { base: { padding: { top: 80, bottom: 80 }, background: "surface" } }, children: [{ id: "hero-cols", type: "columns", props: { stackOn: "tablet" }, style: { base: { columns: [1.2, 1], gap: 48, align: "center" } }, children: [
          { id: "hero-words", type: "box", children: [{ id: "hero-title", type: "heading", props: { text: "Apply online, step by step", level: "1" } }, { id: "hero-text", type: "text", props: { html: "<p>Choose a programme and <strong>apply today</strong>.</p>" } }, { id: "hero-go", type: "button", props: { text: "Start your application", link: { to: "start" } } }, { id: "hero-day", type: "button", props: { text: "Open day", look: "outline", link: { to: "page", pageId: "mba", anchor: "register" } } }] },
          { id: "hero-picture", type: "image", props: { assetId: hero.id, alt: "The campus" } },
        ] }] },
        { id: "programmes", type: "section", props: { anchor: "programmes" }, children: [{ type: "heading", props: { text: "Programmes" } }, { id: "programme-list", type: "programmeList", props: { columns: 2 } }] },
        { id: "numbers", type: "section", children: [{ type: "stats", props: { items: [{ value: "36", label: "months" }, { value: "2", label: "intakes a year" }] } }] },
        { id: "asked", type: "section", props: { width: "narrow" }, children: [{ type: "accordion", children: [{ type: "panel", props: { title: "Can I stop and go on later?" }, children: [{ id: "later", type: "text", props: { html: "<p>Yes, everything is saved.</p>" } }] }] }] },
      ] } },
      { do: "menus", header: [{ id: "m-home", label: "Home", link: { to: "page", pageId: home } }, { id: "m-programmes", label: "Programmes", link: { to: "page", pageId: home, anchor: "programmes" } }, { id: "m-day", label: "Open day", link: { to: "page", pageId: "mba" } }] },
      { do: "change_page", pageId: privacy, set: { sections: [{ id: "privacy-band", type: "section", props: { width: "narrow" }, children: [{ type: "heading", props: { text: "Privacy notice", level: "1" } }, { type: "text", props: { html: "<p>We keep what you send for two years. Write to the college to see or delete it.</p>" } }] }] } },
    );
    check(answer.changed.pages.length === 3 && answer.changed.pages.find((page: any) => page.id === home).lines.some((line: string) => line.includes("hero-title heading")), "the answer is an outline of what changed");
    equal(answer.problems.mustFix, [], "nothing left that would stop it");
    await edit({ do: "change_form", formId: application, set: { name: "Application", steps: [
      { id: "you", title: "About you", fields: [{ key: "firstName", type: "text", label: "First name", required: true, width: "half", mapTo: "lead.firstName" }, { key: "lastName", type: "text", label: "Last name", width: "half", mapTo: "lead.lastName" }, { key: "city", type: "text", label: "City", mapTo: "lead.custom.city" }] },
      { id: "studies", title: "Your studies", fields: [{ key: "programme", type: "programme", label: "Programme", required: true, mapTo: "application.programId" }, { key: "works", type: "yesno", label: "Do you work now?" }, { key: "employer", type: "text", label: "Where?", showIf: { rules: [{ field: "works", is: "equals", value: true }] } }, { key: "schools", type: "repeat", label: "Schools", fields: [{ key: "school", type: "text", label: "School" }] }] },
      { id: "files", title: "Documents", fields: [{ key: "marks", type: "file", label: "Mark sheet", accept: ["pdf", "jpg"], required: true }] },
    ] } }, { do: "add_question", formId: application, stepId: "you", at: 2, question: { key: "born", type: "date", label: "Date of birth", dateRule: "past" } });
    const form = (await good("get_portal_content", { portalId, what: "FORM", id: application })).form;
    equal(form.steps.map((step: any) => step.fields.length), [4, 4, 1], "the form has its steps and questions");

    // ---- What is unsafe goes, and it says so; a link to nowhere is found and put right
    answer = await edit({ do: "add_blocks", afterId: "numbers", blocks: [{ id: "own", type: "section", children: [{ id: "own-html", type: "html", props: { html: "<div onclick=\"steal()\"><p>Hello</p><script>steal()</script><iframe src=\"https://example.com\"></iframe></div>" } }, { id: "nowhere", type: "button", props: { text: "Fees", link: { to: "page", pageId: "fees" } } }] }] }, { do: "css", css: ".pn-hero-title{letter-spacing:-.02em} body{background:url(https://example.com/x.png)} @import url(https://example.com/x.css);" });
    check(/taken out of the HTML: .*<script>/.test(answer.notes.join("\n")) && /onclick/.test(answer.notes.join("\n")) && /CSS: Left out/.test(answer.notes.join("\n")), `it says what was taken out: ${answer.notes}`);
    const own = (await good("get_portal_content", { portalId, what: "PAGE", blockId: "own-html" })).block.props.html;
    check(own.includes("Hello") && !/script|onclick|iframe/.test(own), "and none of it is kept");
    equal(answer.problems.mustFix.map((entry: any) => [entry.blockId, /isn't there/.test(entry.problem)]), [["nowhere", true]], "the link to nowhere has its block");
    answer = await edit({ do: "change_block", blockId: "nowhere", props: { text: "Programmes", link: { to: "anchor", anchor: "programmes" } } });
    equal(answer.problems.mustFix, [], "put right");

    // ---- Another language
    await edit({ do: "languages", others: ["hi"] });
    const texts = await good("get_portal_content", { portalId, what: "TRANSLATIONS", language: "hi", missingOnly: true });
    check(texts.texts.some((entry: any) => entry.key === "hero-title.text" && entry.translation === null), "every text with its key");
    await wrong([{ do: "translations", language: "hi", texts: [{ key: "hero-heading.text", text: "x" }] }], /There is no text with the key/, "a key that isn't there");
    await edit({ do: "translations", language: "hi", texts: [{ key: "hero-title.text", text: "ऑनलाइन आवेदन करें" }, { key: "hero-text.html", text: "<p>कार्यक्रम चुनें<script>1</script></p>" }, { key: "menu:m-home.label", text: "मुख्य पृष्ठ" }] });

    // ---- Preview, staging, never live
    const preview = await good("make_portal_preview_link", { portalId }), token = String(preview.url).split("/").at(-1)!;
    check((await openLink(token, "PREVIEW")).portalId === portalId, "a private link to look at it");
    const shown = await showPreview(token, "", "lang=hi");
    check(shown && JSON.stringify(shown.data).includes("ऑनलाइन आवेदन करें") && JSON.stringify(shown.data).includes("programme-list"), "it shows the home page in Hindi");
    const drawn = cleanPortalCss(String((shown!.data as any).document.site.css), ".portal").css;
    check(drawn.includes("letter-spacing") && !/url\(|import/.test(drawn), "the CSS that is drawn loads nothing from elsewhere");
    check((await showPreview(token, "mba", ""))?.title.includes("open day"), "and the campaign page");
    const staged = await good("publish_portal", { portalId, revision, note: "First try" });
    check(staged.version >= 1 && staged.problems.count.mustFix === 0 && staged.staging.url === null, "on staging, and it says that no address is connected yet");
    await refused("publish_portal", { portalId, to: "LIVE" }, /Publishing it to live is for a workspace admin, in the CRM/, "never live");
    const adminAsk = asking((await connect(admin)).pass);
    const live = await adminAsk("publish_portal", { portalId, to: "LIVE", version: staged.version });
    check(!live.ok && /workspace admin, in the CRM/.test(live.text), "not for an admin either");
    equal((await q(`select "liveVersionId" from "Portal" where id = $1`, [portalId])).rows[0].liveVersionId, null, "nothing is live");

    // ---- Texts people agree to: with full access, and only before it is live
    await refused("change_portal_texts", { portalId, closed: "x" }, /isn't available/, "not for somebody who only builds");
    const agreed = await adminAsk("change_portal_texts", { portalId, consent: "I agree that the college uses my details.", stages: [{ stage: "Under review", label: "We are reading it" }] });
    check(agreed.ok && agreed.data.stages[0].label === "We are reading it", agreed.text);
    check(/There is no stage|there is no stage/.test((await adminAsk("change_portal_texts", { portalId, stages: [{ stage: "Nothing", label: "x" }] })).text), "an unknown stage is refused");

    const stageText = (await good("get_portal_content", { portalId, what: "TRANSLATIONS", language: "hi", missingOnly: true })).texts.find((entry: any) => entry.text === "We are reading it");
    check(stageText, "the words of a stage can be translated as well");
    await edit({ do: "translations", language: "hi", texts: [{ key: stageText.key, text: "हम इसे पढ़ रहे हैं" }] });

    // ---- Versions, and a person who works on it in the meantime
    await edit({ do: "change_block", blockId: "hero-title", props: { text: "Apply now" } });
    const compared = await good("compare_portal_versions", { portalId, from: "STAGING", to: "DRAFT" });
    equal(compared.pages, ["Home: 1 block changed"], "the difference in words");
    const person = await getActingUserById(admin.id) as any;
    const persons = await as(admin, () => getPortal(person, portalId)), theirs = structuredClone(persons.portal.draft) as any;
    theirs.site.title = "Example College of Commerce";
    await as(admin, () => saveDraft(person, portalId, { document: theirs, baseRevision: persons.portal.draftRevision }));
    const stale = await wrong([{ do: "change_block", blockId: "hero-title", props: { text: "Start today" } }], /changed this portal at .*Read again/, "somebody else's change isn't written over");
    revision = Number(/revision (\d+) now/.exec(stale)![1]);
    answer = await edit({ do: "change_block", blockId: "hero-title", props: { text: "Start today" } });
    check(/version \d+\. restore_portal_version/.test(answer.before), `their draft is kept as a version first: ${answer.before}`);
    const versions = await good("list_portal_versions", { portalId });
    check(versions.versions.some((version: any) => /before changes with/.test(version.note ?? "")) && versions.versions.some((version: any) => version.staging), "it is in the list");
    const kept = Number(/version (\d+)/.exec(answer.before)![1]);

    // ---- Undo in the CRM
    const changes = await as(admin, () => listAiChanges(person)), rows = changes.changes.filter((change) => change.record.name === "Example College");
    check(rows.some((row) => row.what === "Created portal") && rows.some((row) => /on staging/.test(row.what)), `AI changes names them: ${rows.map((row) => row.what)}`);
    const offer = rows.find((row) => row.undo.state === "OFFERED")!;
    equal([offer?.what, rows.filter((row) => row.undo.state === "OFFERED").length], ["Changed the draft of portal", 1], "the draft can go back once");
    const opened = await as(admin, () => openAiChange(person, offer.id));
    equal(opened!.fields.map((field) => [field.before, field.state]), [[`Version ${kept}`, "READY"]], "to the version from before");
    const undone = await as(admin, () => undoAiChanges(person, [offer.id]));
    equal(undone[0].outcome, "UNDONE", undone[0].message);
    const back = await as(admin, () => getPortal(person, portalId));
    equal([back.portal.draft.site.title, JSON.stringify(back.portal.draft).includes("Start today")], ["Example College of Commerce", false], "the draft is the person's again");
    equal((await as(admin, () => undoAiChanges(person, [offer.id])))[0].outcome, "NOTHING", "a second press does nothing");
    const again = await good("list_portal_versions", { portalId });
    check(again.versions.some((version: any) => /before it was undone/.test(version.note ?? "")), "what the AI made is kept too");
    revision = back.portal.draftRevision;
    const restored = await good("restore_portal_version", { portalId, version: staged.version, revision });
    check(/Version \d+ is in the draft/.test(restored.done) && restored.revision > revision, "an older version comes back into the draft");
    await refused("restore_portal_version", { portalId, version: staged.version, revision }, /Read again/, "not over a newer draft");
    await refused("restore_portal_version", { portalId, version: 999, revision: restored.revision }, /no version 999/, "a version that isn't there");

    // ---- A long page comes as an outline; the answers stay within the limit
    revision = restored.revision;
    const long = "Words about the programme. ".repeat(200);
    await edit({ do: "add_page", page: { id: "long", title: "Long", path: "long", sections: Array.from({ length: 20 }, (_, at) => ({ id: `long-${at}`, type: "section", children: [{ id: `long-text-${at}`, type: "text", props: { html: `<p>${long}</p>` } }] })) } });
    const outline = await good("get_portal_content", { portalId, what: "PAGE", id: "long" });
    check(outline.outline.length === 40 && !outline.sections, "a page that is too long for one answer is an outline");
    check((await good("get_portal_content", { portalId, what: "PAGE", blockId: "long-3" })).block.children[0].props.html.length > 5000, "and one block of it in full");
    check((await good("get_portal_content", { portalId, what: "PAGE", id: home, version: staged.version })).sections.length >= 4, "a page of an older version");
    for (const what of ["LOOK", "SITE", "MENUS", "CSS"]) await good("get_portal_content", { portalId, what });
    await good("get_portal_content", { portalId, what: "PART", id: "top" });

    // ---- Once it is live: agreement texts no more
    const now = await as(admin, () => getPortal(person, portalId));
    await as(admin, () => publishPortal(person, portalId, { to: "LIVE", baseRevision: now.portal.draftRevision }));
    check(/this portal is live/.test((await adminAsk("change_portal_texts", { portalId, consent: "x" })).text), "texts that count at once aren't changed on a live portal");
    equal((await q(`select count(*)::int as n from "PortalVersion" v join "Portal" p on p."liveVersionId" = v.id where p.id = $1`, [portalId])).rows[0].n, 1, "a person did publish it");

    // ---- Who may not
    const others: Array<[string, string]> = [["another workspace", (await connect(stranger)).pass], ["a role without portals", (await connect(silent)).pass], ["a workspace without the module", (await connect(outsider)).pass]];
    const args: Record<string, Record<string, unknown>> = {
      list_portals: {}, get_portal: { portalId }, get_portal_content: { portalId, what: "PAGE", id: home }, check_portal: { portalId }, get_portal_kit: {}, list_portal_files: { portalId }, list_portal_versions: { portalId }, get_portal_results: { portalId }, compare_portal_versions: { portalId, from: "STAGING" },
      create_portal: { name: "No", kind: "education" }, edit_portal: { portalId, revision, edits: [{ do: "remove_page", pageId: "long" }] }, change_portal_texts: { portalId, closed: "x" }, add_portal_picture: { portalId, url: "https://example.com/a.png" }, change_portal_file: { portalId, fileId: logo.assetId, alt: "x" },
      make_portal_upload_link: { portalId }, make_portal_preview_link: { portalId }, publish_portal: { portalId }, restore_portal_version: { portalId, version: 1, revision },
    };
    equal(Object.keys(args).sort(), [...NAMES].sort(), "every tool is tried");
    const image = async () => JSON.stringify((await q(`select p.*, (select count(*) from "PortalVersion" v where v."portalId" = p.id) as versions, (select count(*) from "PortalLink" l where l."portalId" = p.id) as links, (select string_agg(a.alt, ',' order by a.id) from "PortalAsset" a where a."portalId" = p.id) as alts from "Portal" p where p."tenantId" = $1 order by p.id`, [tenantId])).rows);
    const was = await image();
    for (const [who, key] of others) for (const [name, input] of Object.entries(args)) {
      const got = await asking(key)(name, input);
      if (who === "another workspace" && ["list_portals", "get_portal_kit", "create_portal"].includes(name)) { check(got.ok && !got.text.includes("Example College"), `${who}, ${name}: only their own`); continue; }
      check(!got.ok && (who === "another workspace" ? /doesn't exist|isn't there any more/.test(got.text) && got.text === (await asking(key)(name, { ...input, portalId: randomUUID() })).text : got.text === "This tool isn't available to this account."), `${who}, ${name}: ${got.text}`);
    }
    for (const [name, input] of Object.entries(args)) { const got = await asking((await connect(looker)).pass)(name, input); check(got.ok === READS.includes(name), `read only, ${name}: ${got.text.slice(0, 200)}`); }
    equal(await image(), was, "nothing of the portal moved");
    // An unattended agent is never given these tools, whatever is asked for it.
    await assert.rejects(as(admin, () => createAgent(admin as any, { name: "Night desk", responsibleId: admin.id, confirmerId: null, records: "ALL", recordsOfId: null, templateId: null, tools: ["list_portals", "edit_portal"], showContacts: false, limits: {} } as any)));
    checks++;
    const agent = await as(admin, () => createAgent(admin as any, { name: "Night desk", responsibleId: admin.id, confirmerId: null, records: "OWN", recordsOfId: builder.id, templateId: null, tools: ["list_lead_statuses"], showContacts: false, limits: {} } as any)) as any;
    for (const [name, input] of Object.entries(args)) check((await asking(agent.key)(name, input)).text === "This tool isn't available to this account.", `an agent, ${name}`);

    // ---- What is kept about it
    const log = (await q(`select * from "McpActivity" where "tenantId" = $1`, [tenantId])).rows;
    check(log.some((row: any) => row.tool === "edit_portal" && row.outcome === "OK" && row.recordType === "PORTAL") && !JSON.stringify(log).includes("Apply online, step by step"), "the log names the portal, not the words that were written");
    check((await q(`select count(*)::int as n from "PortalSubmission" where "tenantId" = $1`, [tenantId])).rows[0].n === 0, "nobody applied");
    const biggest = new Map<string, number>(); for (const [name, size] of sizes) biggest.set(name, Math.max(size, biggest.get(name) ?? 0));
    check([...biggest.values()].every((size) => size < MAX_ANSWER_CHARACTERS * 0.75), "every answer is well within the limit");
    console.log([...biggest].sort((first, second) => second[1] - first[1]).slice(0, 14).map(([name, size]) => `${name}: ${size}`).join("\n"));
    console.log(`mcp-portals-smoke: ${checks} checks passed`);
  } finally {
    const mine = [make.tenants];
    for (const { storageKey } of (await q(`select "storageKey" from "FileObject" where "tenantId" = any($1)`, mine)).rows) await deletePrivateFile(storageKey).catch(() => undefined);
    // Links, versions, files and logs go with their portal; the file rows after them.
    for (const table of ["Portal", "FileObject", "Intake", "ApplicationStage", "Program", "University", "ProductCatalog", "FieldDefinition", "Notification"]) await q(`delete from "${table}" where "tenantId" = any($1)`, mine).catch((error) => console.error(table, error.message));
    await make.cleanUp();
    const left = (await q(`select (select count(*) from "Portal" where "tenantId" = any($1)) + (select count(*) from "Tenant" where id = any($1)) + (select count(*) from "FileObject" where "tenantId" = any($1)) as n`, mine)).rows[0].n;
    if (Number(left)) console.error(`mcp-portals-smoke left ${left} rows behind`);
  }
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
