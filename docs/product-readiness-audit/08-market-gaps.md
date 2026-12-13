# 08 — Market feature-gap analysis (education-first, SMB-capable CRM)

Date: 2026-12-03. Read-only analysis of `/Users/arjunh/Documents/crm/crm`, plus web research.
Launch scale assumed: 10–50 customer workspaces, up to 500 users, a few million leads.

Status: COMPLETE (2026-12-03). All 7 sections written.

---

## 1. Product inventory

Depth ratings, based on reading the code (not the checklists):
- **Solid**: a real data model, server logic, UI and jobs, usable in production.
- **Basic**: works end to end but is thin, or a buyer-critical piece is missing.
- **Shell-only**: a table or screen exists, but there is little or no working behaviour.
- **Placeholder**: a catalog entry or plan only.

Paths are relative to `/Users/arjunh/Documents/crm/crm`. The module catalog is `PlatformModule` (28 keys; seed in `migrations/0037_module_entitlements.sql:64-93`).

### 1.1 Core CRM

| Capability | Depth | Evidence and notes |
|---|---|---|
| Leads: list, detail, bulk actions, status definitions, tags, owner, score | **Solid** | `src/app/dashboard/leads/**`, `src/app/api/leads/{bulk,ids,status-counts}`, `migrations/0124_lead_status_definitions.sql`. The base `Lead` table is thin (name, email, phone, source, company, status, tags; `db-bootstrap/base-schema.sql:1134`). Everything education-specific (course, city, 12th %, parent phone) must be a custom field. |
| Duplicate detection, merge and unmerge | **Solid** (UI gaps) | `src/lib/server/dedupe.ts`, `src/app/api/dedupe/{rules,scan,matches,merge,unmerge,audits}`, migrations 0057, 0116, 0117. Rules are configurable. Merge cannot pick field values in the UI, and there is no merge from the lead page (round-2 plan H1). |
| Opportunities: pipelines, stages, opportunity types with their own stages and fields, kanban, sharing | **Solid** | `src/app/dashboard/opportunities/**` (kanban in `page.tsx`), `src/app/api/{pipelines,opportunity-types,type-custom-fields}`, `migrations/0102_opportunity_type_program_link.sql`, `0125_stage_archive.sql`. **No products or line items, quotes or forecast.** |
| Activities: custom activity types, system activity types | **Solid** | `src/app/api/activity-types`, `migrations/0141_system_activity_types.sql` |
| Tasks: queues, playbooks, dependencies, checklists, recurrence, reminders, SLA, calendar view (day/week/month) | **Solid** | migrations 0012, 0024–0028; `src/app/dashboard/tasks/page.tsx:197-199` (calendar) |
| Smart Views and Lists (static and smart) | **Solid** | `src/app/dashboard/views`, `src/app/dashboard/lists`, `migrations/0029_view_governance.sql` |
| Notes | **Basic** | The `mentions` column exists but is always saved empty, and there is no @-picker (`src/lib/server/crm.ts:663`; round-2 plan H2). |
| Record sharing, teams, sales groups, record scope (own/team/all) | **Solid** | `migrations/0031_record_sharing.sql`, `src/lib/server/record-scope.ts`, `src/app/api/{teams,sales-groups}` |
| Global search | **Basic** | `src/app/api/search` |
| Calendar sync, meeting invites, booking links | **Missing** | No Google or Microsoft code and no `.ics` (round-2 plan G3) |

### 1.2 Lead capture and sources

| Capability | Depth | Evidence |
|---|---|---|
| Form builder: 10 field types, multi-step, conditional logic, styling, embed code, analytics, drop-off, drafts | **Basic** | `src/components/forms/form-editor.tsx:177-188` has Text, Textarea, Number, Email, Phone, Date, Select, Checkbox, Radio, Hidden. **There is no file upload, OTP verification, CAPTCHA, consent checkbox type, catalog-driven course/campus picker, payment field or signature.** Public submit takes JSON only (`src/app/api/public/forms/[identifier]/submit/route.ts`). Rate limiting is present. |
| Hosted form pages | **Basic** | `src/app/f/[slug]`, `src/app/public-form/[id]` |
| Landing-page builder | **Missing** | Not found |
| Inbound lead webhook (signed), test console, dead-letter log | **Solid** | `src/app/api/integrations/inbound/leads`, `src/app/dashboard/settings/integrations/section-lead-capture.tsx`, `migrations/0042_inbound_webhook_governance.sql` |
| CSV import with templates and jobs | **Solid** | `src/app/api/integrations/csv/{preview,templates,jobs}`, `migrations/0041_import_governance.sql` |
| Public REST API v1 (leads, opportunities, opportunity types, lead+opportunity) and API keys | **Basic** | `src/app/api/v1/**`. **There is no API reference** (round-2 plan G7). |
| Website visit tracking script | **Basic** | `src/app/api/tracking/script/route.ts`. It only records visits when `leadId` or `email` is in the URL: no anonymous visitor identification, no cookie stitching. |
| UTM capture | **Basic** | `src/lib/server/crm.ts:1584` reads `utm_source`, `utm_medium` and `utm_campaign` from forms and tracking. There is no gclid/fbclid, ad group or keyword, and UTM is not a first-class lead field (checklist M12 item open). |
| Meta/Google lead-ads sync; Shiksha, CollegeDunia, CollegeDekho, Careers360 connectors; email-parser inbox for portals | **Missing** | No code (grep for shiksha, collegedunia, leadgen returned 0). Only a proposal exists (round-2 plan §9.3). |

### 1.3 Distribution, scoring and AI

| Capability | Depth | Evidence |
|---|---|---|
| Distribution engine: rule sets, conditions, round robin or weighted, territory field, per-user quotas and windows, availability, simulation, reassignment, fairness report | **Solid** | `src/lib/server/distribution-engine.ts:47-74`, `src/app/api/assignment/{rule-sets,rules,simulate,simulations,reassign}`, migrations 0033, 0082 |
| Lead scoring: rules, plus self-learning logistic regression and gradient-boosted models in a Python ML service, recompute, quality report | **Solid** (differentiator) | `src/lib/server/self-learning-scoring.ts`, `ml-service/app/{model,features,nba}.py`, migrations 0014, 0020 |
| Next-best-action: rules, strategies, manager approval, ML ranking | **Solid** | `src/lib/server/next-best-action.ts`, migrations 0035, 0039 |
| AI copilot: assist, draft message, natural-language to report, prompt templates, usage and cost; any OpenAI-compatible endpoint (Groq, etc.) | **Basic to Solid** | `src/lib/server/ai-assistant.ts:145-230`, `src/app/api/ai/{assist,draft-communication,nl-report,prompt-templates,usage}` |
| **AI voice bot** (Pipecat; Groq Whisper; gpt-oss or Claude; Google Chirp or Azure TTS; Hindi/English/Hinglish; knowledge base RAG; Plivo; live transfer owner then team; retries; calling hours and holidays; field mapping; instant call on new enquiry; bulk and campaign dialling; summary and outcome; dashboard) | **Solid, but blocked** | `voice-bot/app/*.py`, `src/lib/server/voice-bot-*.ts`, `src/app/dashboard/voice-bots/**`, migrations 0142–0147. **The module is on hold: there is an open production bug (test call "Invalid URL") as of 2026-11-30.** |
| AI summaries of human calls; call transcription | **Missing** | `TelephonyCallLog.transcript` is an unused placeholder (`src/lib/server/call-recordings.ts:86-102`) |

### 1.4 Communication

| Capability | Depth | Evidence |
|---|---|---|
| Outbound email | **Basic, with security debt** | A hand-written SMTP client with no STARTTLS (password sent in clear on port 587), plain text only, no HTML editor, header-injection risk (`src/lib/server/communications.ts:1067-1133`; round-2 plan §3.1). There is a system mailer via nodemailer (`src/lib/server/system-email.ts`). |
| WhatsApp and SMS | **Shell-only** | Channel types exist, but delivery is only through a **"Generic HTTP"** connector configured in raw JSON (`communications.ts:22-27,1038-1060`). There are **no BSP adapters** (Meta Cloud API, Gupshup, Interakt, WATI), **no template sync with Meta, no DLT template IDs, and no media or buttons.** The settings form was broken as of the 2026-10-04 audit. |
| Two-way conversations and inbox (inbound WhatsApp/SMS/email on leads) | **Missing** | "No inbound WhatsApp/SMS/email on leads (only Service Desk email)" (round-2 plan §3.1). The designed redesign (§4) is not built. |
| Delivery, open and click tracking | **Shell-only** | Report counters exist (`src/lib/server/marketing-communications.ts:123-124`). The provider webhook is spoofable and events never update the message (round-2 plan §3.1). There is no own tracking pixel or link redirect. |
| Consent, suppression, unsubscribe, frequency caps, lawful basis, consent history | **Solid** (data model) | `migrations/0046,0058`, `src/app/unsubscribe`, `src/app/dashboard/settings/messaging/frequency-limits` |
| Snippets and templates with versions and approval | **Basic** | `src/app/api/communications/{templates,snippets}` |
| Email sync with Gmail or Outlook; send from the rep's own mailbox; email logging | **Missing** | No OAuth anywhere (round-2 plan §9.1) |
| In-app notifications (realtime SSE, preferences) | **Solid** | `src/lib/server/realtime-notifications.ts`, `src/app/api/notifications/sse` |
| Notification email, push or digest | **Missing** | Round-2 plan G2 |

### 1.5 Telephony and call centre

| Capability | Depth | Evidence |
|---|---|---|
| Native Plivo connector: click-to-call, inbound routing to owner with fallback, signed callbacks, recordings | **Solid** (one provider) | `src/lib/server/plivo.ts`, `src/app/api/integrations/telephony/{plivo,click-to-call,webhook,agent-popup,call-logs}`, migrations 0045, 0140 |
| Generic telephony webhook for other providers | **Basic** | Exotel, Knowlarity, Ozonetel, MCube, MyOperator, Tata Smartflo and Twilio are named as search keywords or planned only (`src/lib/settings-pages.ts:73`) |
| Call centre workspace, queues, agent availability and capacity, dispositions framework, scripts, recordings governance, DND, consent checks, telephony scoring signals | **Solid** | `src/app/dashboard/call-center/**`, `src/lib/server/{call-queues,agent-availability,dispositions,call-scripts,call-recordings,telephony-signals}.ts`, migrations 0047–0054 |
| Call campaigns: audience, retry and callback policy, dialled by people or bot | **Basic to Solid** | `src/lib/server/call-campaigns.ts:19-32`. Agents pull calls; there is **no progressive or power dialler** for humans. |
| IVR menu builder, missed-call number, SIM-based mobile call tracking | **Missing** | Not found |

### 1.6 Marketing

| Capability | Depth | Evidence |
|---|---|---|
| Campaigns: audiences in batches, test send, launch, fatigue, split test, cost entries, ROI reports | **Basic to Solid** | `src/app/api/marketing/{campaigns,audience,cost-entries,fatigue-settings}`, `src/lib/server/marketing-cost.ts`, migrations 0021, 0136. Delivery is limited by the channel gaps in 1.4. |
| Journeys: branching, attribution explorer, journey performance | **Solid** (engine) | `src/lib/server/marketing-journeys.ts`, migrations 0036, 0085 |
| Automations v2: about 55 triggers (lead, opportunity, activity, task, call, communication, case, app event, schedule) and about 60 actions incl. distribute, score, award points, voice-bot call, webhook, split test; drafts, versions, test, enrolment | **Solid** | `src/components/automations/trigger-types.ts`, `src/app/dashboard/automations-v2/[id]/builder-shared.tsx`, `src/app/api/automation-v2/**`. **No application or admission triggers or actions** (checklist M12 open). |
| Email designer (HTML or drag-and-drop) | **Missing** | Decided in round-2 plan §3.2, not built |

### 1.7 Education domain (applications and admissions)

| Capability | Depth | Evidence |
|---|---|---|
| Catalog: universities, campuses, programs, courses, specializations, intakes, fee plans, scholarship rules, eligibility rules, versions | **Basic** (CRUD only) | `src/app/api/catalog/**`, `src/app/dashboard/settings/data/catalog`, `migrations/0100_product_catalog_schema.sql`. Fee plans and scholarships are stored but **not used** by any workflow. |
| Applications: create, list, detail; per-program stages; stage history with reasons; numbering rules (financial year, prefix, locking) | **Basic** | `src/app/dashboard/applications/**`, `30_APPLICATIONS_PHASE_ONE.md`, `31_…`, `migrations/0110,0111` |
| Document checklist: internal upload, review (verify/reject/expiry), stage gate | **Basic to Solid** (internal only) | `32_APPLICATION_DOCUMENTS_PHASE_THREE.md`, migrations 0112, 0113. Only staff upload (PDF/JPEG/PNG up to 5 MB). **Applicants cannot upload**, and reminders go only to the owner via the in-app bell (`33_…`; round-2 plan G5). |
| Eligibility: education level, %, entrance exam; explainable result; stage gate | **Basic** | `34_…`, `35_…`, migrations 0114, 0115 |
| Offers, conditional offers, offer letters, acceptance, deferral, refund | **Shell-only** | Tables only (`ApplicationOffer`, `ApplicationDecision` in `migrations/0101_application_enrollment_schema.sql`), no code (round-2 plan G1) |
| Fee and payment milestones, payment gateway (Razorpay, PayU, Cashfree), receipts | **Missing** | `ApplicationPaymentMilestone` table only; grep for razorpay, payu, cashfree, stripe returned 0 |
| Enrolment | **Shell-only** | `Enrollment` table only |
| Applicant/student/parent self-service portal (login, application form, upload, pay, track status) | **Missing** | No portal routes |
| Counselling workspace, sessions, student profile, readiness, objections, parent/guardian | **Placeholder** | `COUNSELING` module; checklist M14 0/20 complete |
| Entrance test, GD-PI or interview scheduling and scoring | **Missing** | Not found |
| Lead→application conversion preserving attribution; application reports and automations | **Missing** | Checklist M12 items open |
| Multi-campus, multi-program, intakes | **Basic** | Catalog entities exist and opportunity types link to programs (0102). There is no campus-level data partitioning. |

### 1.8 Partners, gamification and payouts

| Capability | Depth | Evidence |
|---|---|---|
| Partner organizations, hierarchy, partner logins (Primary, Manager, Member, Finance roles), visibility targeting | **Solid** (foundation) | `src/app/dashboard/settings/access/partners/page.tsx:35`, `src/lib/server/partner-access.ts`, migrations 0001, 0013 |
| Commission rules, ledger, payout cycles, partner invoices (PDF), disputes, payment references | **Solid** (differentiator) | `src/lib/server/{commission,payouts,partner-invoices,payout-disputes}.ts`, `src/lib/server/invoice-pdf.tsx`, migrations 0002–0005, 0034, 0106 |
| Gamification: points rules, badges, leaderboard, rewards catalogue and redemptions, my-points | **Solid** (differentiator) | `src/app/dashboard/{leaderboard,my-points}`, `src/lib/server/{gamification,badges,leaderboard}.ts`, migrations 0006, 0007, 0010, 0011 |
| Partner lead registration, deal protection, partner performance dashboard, KYC, partner onboarding | **Missing** | Checklist M13 0/20 complete; round-2 plan G6 |

### 1.9 Reporting and analytics

| Capability | Depth | Evidence |
|---|---|---|
| About 50 inbuilt reports (funnels, source ROI, campaign ROI, attribution, counsellor productivity, rep performance, SLA, telephony, data quality, anomaly, cohort, period comparison) | **Solid** | `src/lib/server/inbuilt-reports.ts` |
| Custom report builder, versions, drafts, sharing; semantic metrics, calculated metrics, grain snapshots; dashboards with tabs, layouts and widgets; annotations; scheduled email delivery with PDF/CSV; compare; NL→report | **Solid** | `src/app/dashboard/reports/**`, `src/lib/server/{reporting-query,metrics,calculated-metrics,report-schedules,report-pdf}.ts`, migrations 0086–0093, 0131–0134 |
| Sales forecasting, revenue quotas and targets, territory hierarchy | **Missing** | Only assignment quotas exist (distribution engine) |
| Application/admission funnel reports (by intake, course, campus; fee collection; yield) | **Missing** | Checklist M12 open |

### 1.10 Service desk

| Capability | Depth | Evidence |
|---|---|---|
| Cases: types, statuses, priorities, queues, SLA policies, macros, attachments, email-to-case inbound addresses, CSAT survey (public page), internal knowledge base, case analytics | **Solid** | `src/app/dashboard/cases/**`, `src/app/api/case-*`, `src/app/case-survey/[id]`, `src/app/api/knowledge-base/**`, migrations 0038, 0084. **No public help centre** (round-2 plan G11). |

### 1.11 Platform, administration and security

| Capability | Depth | Evidence |
|---|---|---|
| Multi-tenant platform admin: tenants, module entitlements with dependencies and impact preview, module health, emergency suspension, usage limits, impersonation with review, jobs and dead-letter, rate limits, retention, schema status | **Solid** | `src/app/platform-admin/**`, `src/lib/server/{module-*,usage-limits,job-*}.ts`, migrations 0037, 0118–0122 |
| Roles, permission templates, field-level permissions (editable/readonly/hidden), privileged-action approvals, audit log with review workflows | **Solid** | `src/lib/server/{field-permissions,privileged-actions,audit-review}.ts`, migrations 0080, 0081 |
| MFA (TOTP, backup codes, trusted devices), password policy, session and device management, IP restrictions, SCIM v2 provisioning | **Solid** | `src/app/api/mfa/**`, `src/app/api/scim/v2`, `src/lib/server/{security-policy,sessions}.ts` |
| **SSO (SAML/OIDC, Google or Microsoft login)** | **Missing** | `src/lib/server/scim.ts:17`: "this app has no SSO/SAML login of its own" |
| Privacy: export and delete requests per contact, consent lawful basis and history, retention policies, export approval for sensitive fields | **Basic to Solid** | `src/lib/server/privacy.ts`, migrations 0044, 0058, 0123 |
| DPDP specifics: purpose-wise notice, minors and verifiable parental consent, consent-manager integration, 72-hour breach workflow | **Missing** | Not found |
| Sandbox/test workspaces | **Basic** | An environment flag exists, but messages and webhooks still go out (round-2 plan H3) |
| Secrets at rest | **Partial** | Encrypted only for marketplace apps; provider, integration and API-key secrets are plain text (round-2 plan §9.1) |
| Hosting | Self-hosted Docker on an **India-region VPS** (`deploy/vps`, `docs/VPS_DEPLOYMENT.md`) | Data residency in India is a selling point versus HubSpot |

### 1.12 Customisation

| Capability | Depth | Evidence |
|---|---|---|
| Custom fields: Text, Textarea, Number/Currency/Percent, Dropdown, Multi-select, Boolean, Date, Datetime; per-opportunity-type fields with ordering | **Basic to Solid** | `src/lib/custom-field-types.ts`, `src/app/api/{custom-fields,type-custom-fields}` |
| Custom objects | **Shell-only** | `ObjectDefinition.isCustom` column (`db-bootstrap/base-schema.sql:1249`); no runtime |
| Validation rules, dependent picklists, page layouts or record-type layouts, formula fields | **Missing** | Not found (stage-required fields exist through opportunity types and reports) |
| Workspace appearance, themes, personalization | **Solid** | `src/app/dashboard/settings/workspace/appearance`, `migrations/0096` |
| Localisation: UI translation, Indian languages | **Missing** | No i18n library (round-2 plan G8). INR and timezones are handled. |

### 1.13 Marketplace, integrations and mobile

| Capability | Depth | Evidence |
|---|---|---|
| Marketplace framework for custom apps: review, scopes, signed events, retries, actions, reports, basic sync, health, dependencies, blocklist, signing-secret rotation | **Solid** (framework) | `src/lib/server/marketplace*.ts`, migrations 0060–0072, 0094, 0095, 0107, 0129 |
| **Ready-made connectors** (Zapier, Slack, Google, Meta, Razorpay, Tally, DigiLocker, e-sign, LMS/SIS) | **Missing** | "No ready-made connectors at all"; no OAuth (round-2 plan §9.1). Plivo is the only native connector. |
| Outbound webhooks with governance; external push | **Solid** | `src/app/api/integrations/webhooks`, `src/lib/server/webhook-outbox.ts`, `migrations/0043` |
| Mobile | **Basic** | Responsive web plus an installable PWA manifest (`src/app/manifest.ts`). **There is no service worker, no offline mode, no native app, no SIM call logging, no check-in and no push notifications.** |

### 1.14 Scale notes for the launch target (10–50 workspaces, up to 500 users, a few million leads)
- **Built for this scale:** tenant RLS on all tables (`migrations/0103`), wave-1 indexes (`0137`), a BullMQ worker with fairness across tenants (`src/lib/server/job-fairness.ts`), per-tenant usage limits (`0119`), and roll-ups for reports (`0008`, `src/lib/server/report-rollups.ts`).
- **Risk:** marketplace sync sends only the first 200 records (round-2 plan §9.1).
- **Risk:** the dedupe scan and smart-list evaluation over millions of leads need load testing before launch. I did not verify them.

---

## 2. Competitor benchmark

**Method and caveats:**
- Most feature evidence is the vendor's own marketing (claims, not tested).
- Pages that could not be fetched: extraaedge.com (TLS error), pipedrive.com/pricing (403) and freshworks.com pricing (403). For those, search snippets and third-party listings were used.
- I could not confirm India SMS DLT handling for any vendor from official pages.

### 2.1 Education group

#### LeadSquared (Education / Higher-Ed CRM)
**Applicant portal and portals**
- Self-serve applicant portal: custom application forms, document upload and verification, payment gateway and token-fee collection ([higher-ed](https://www.leadsquared.com/education/higher-education-crm/), [student engagement](https://www.leadsquared.com/us/education/student-engagement-platform/)).
- **Publisher Portal**: aggregators push leads in and see their own performance reports ([portals](https://www.leadsquared.com/portals/)).
- A "Document Designer" quota appears in the plans; I found no explicit offer-letter feature.

**Agents, consultants and lead sources**
- Channel-partner CRM for agents and consultants, with agent attribution ([recruitment](https://www.leadsquared.com/us/education/student-recruitment-software/)).
- **Native Shiksha connector** ([shiksha](https://www.leadsquared.com/shiksha-integration)). A case study cites CollegeDunia and CollegeDekho panels.

**Communication**
- WhatsApp Business API through "Converse", run via third-party WhatsApp service providers (Zoko is named) ([help](https://help.leadsquared.com/?p=15155)).
- Call centre and mobile cloud calling. Telephony integrations named: Twilio, RingCentral, Ameyo, Knowlarity.

**Mobile CRM:** offline mode, check-in/out, geofencing, "Leads Near Me" and speech-to-text. Territory Management and Journeys are paid add-ons ([plans](https://www.leadsquared.com/sales-crm-plans/), page modified 2026-04-16).

**AI**
- **NoteSpark**: call transcripts, summaries, sentiment, and action items turned into tasks ([notespark](https://www.leadsquared.com/notespark/)).
- **Invorto**: multilingual AI voice agent ([invorto](https://www.leadsquared.com/invorto/)).
- Chatbot and prospect scoring.
- 2026-10: AI agents at Lincoln Tech for lead prioritisation, application checks and follow-ups ([news](https://www.leadsquared.com/us/news/lincoln-tech-ai-student-enrollment/)).

**Compliance:** ISO 27001. India hosting, SOC 2 and a DPDP statement: not verified.

**Pricing:** Sales Pro ₹2,500 and Sales Super ₹5,000 per user/month, billed annually ([plans](https://www.leadsquared.com/sales-crm-plans/), 2026-04). Education bundles are "contact sales". Marketing automation is priced separately per account.

#### Meritto (formerly NoPaperForms)
**Positioning:** an enrolment "system of record" from enquiry to enrolment ([meritto](https://meritto.com/)). Its fee product, **Collexo**, handles payments: Juspay, EMI from 8 lenders, auto-debit and settlement webhooks ([roundup 3](https://www.meritto.com/blog/whats-new-at-meritto-the-quarterly-roundup-3/)).

**Application management**
- Drag-and-drop form builder; one login across multiple courses.
- DocVerify document checks and an exam-vendor integration.
- Referral recommendation forms.
- Group discussion / written test / personal interview (GD-WAT-PI) management with online scoring, as add-ons ([HE CRM](https://www.meritto.com/crm-for-higher-education-colleges-universities/)).

**Lead sources and allocation**
- Claims **50+ lead portals** (Shiksha, Careers360, CollegeDekho), plus remarketing audiences pushed to Google and Facebook ([LP](https://www.meritto.com/admission-management-software-dom-lp-1-book-a-demo/)).
- Counsellor allocation by location, course or language; counsellor productivity reports.
- Agents and channel-partner management.

**Communication:** WhatsApp Business API with **Echo** WhatsApp live chat; SMS and voice as add-ons; one credit wallet covers WhatsApp, email, SMS, voice and AI. Mobile app.

**AI**
- **Mio AI**: portal agent and website agent (2025-07).
- **Mio AI Voice**: autonomous qualifying and reactivation calls (2025-12-19) ([Quint](https://www.thequint.com/brandstudio/meritto-launches-mio-ai-voice-agents-for-education-enrollments)).

**Compliance:** ISO 27001; SOC 2 Type 1; a claimed DPDP page; SSO via Okta and Azure AD.

**Pricing:** annual, by **application volume**, not per user ([packages-pricing](https://www.meritto.com/packages-pricing/), undated).
- Starter up to 15 users, Growth up to 25, Pro up to 50.
- Roughly **$8k–$55k per year** depending on application band; above 50k applications is contact sales.

#### ExtraaEdge (Pune)
- Application form builder, video group-discussion/interview and counselling, payment integration ([softwareone](https://platform.softwareone.com/vendor/extraaedge/VND-7852-1400)).
- Two-way WhatsApp and live chat.
- IVR product ([IVR](https://www.extraaedge.com/products/ivr/)).
- Counsellor mobile app with incoming/outgoing call capture ([App Store](https://apps.apple.com/be/app/extraaedge-new/id6449466185)).
- AI: VidyaGPT chatbot and "Vidya AI for Counselors".
- Lead sources: 20+ publishers including Shiksha, CollegeDunia and CollegeDekho ([blog](https://www.extraaedge.com/blogs/master-the-art-of-lead-integration/)).
- Separate study-abroad CRM.
- Reviewers complain about duplicate leads and sync issues ([Capterra](https://www.capterra.com/p/184015/ExtraaEdge/)).
- Pricing: custom quotes. Third-party estimates are about $30/user/month ([SourceForge](https://sourceforge.net/software/product/ExtraaEdge/)), low confidence.

#### Salesforce Education Cloud
- Agentforce recruitment and admissions sub-agents ([agentforce edu](https://www.salesforce.com/agentforce/use-cases/education/recruitment-admissions/)):
  - Student Recruitment
  - Financial Aid Inquiry
  - Transfer Credit (Spring '26 beta)
- Agents can register campus tours and start applications via chat.
- Data 360, Tableau Next and Slack are bundled.
- WhatsApp and voice are not mentioned on the education agent page.
- Pricing (non-profit education list, USD per user/month, annual): Core $87, Advanced $131, Sales/Service Max $350 ([IN pricing](https://www.salesforce.com/in/education/pricing/), around 2025-11). The Agentforce add-on is contact sales.

#### Zoho CRM for Education and the lead-portal ecosystem
- Zoho's education offering is a vertical page on standard Zoho CRM ([zoho edu](https://www.zoho.com/crm/education)), at the same price as Zoho CRM below.
- Shiksha, CollegeDunia and CollegeDekho have **no public API docs**.
- Leads are delivered by:
  - portal-side webhook/POST that the portal's account manager configures ([LS help](https://help.leadsquared.com/?p=16747));
  - lead-panel exports;
  - vendor connectors.
- The portals charge per lead or per admission.

### 2.2 General group

#### Zoho CRM
**Sales features** ([comparison](https://www.zoho.com/crm/comparison.html))
- Cadences, forecasting, territory management (Enterprise and above).
- CPQ, quotes and invoices.
- Approvals (Enterprise and above), sandboxes.

**Customisation:** custom modules (10–500 by tier), validation rules, Blueprint (process enforcement), Journey Builder.

**Other:** Motivator gamification and incentives; 1,000 free portal invites; native WhatsApp; PhoneBridge plus Exotel and Knowlarity integrations.

**India data centres:** Mumbai and Chennai.

**AI:** Zia LLM, prebuilt Zia agents, Agent Studio and an MCP server (2025-07, [BW](https://secure.businesswire.com/news/home/20250717118204/en/Zoho-Launches-Zia-LLM-and-Deepens-AI-Portfolio-with-Prebuilt-Agents-Custom-Agent-Builder-MCP-and-Marketplace)). Q1 2026 added a choice of LLM.

**Pricing:** INR per user/month, annual: Standard ₹800, Professional ₹1,400, Enterprise ₹2,400, Ultimate ₹2,600. Monthly billing: ₹1,300 / ₹2,100 / ₹3,000 / ₹3,200. GST extra. Free for 3 users.

#### Freshsales (Freshworks CRM)
- Built-in phone, email and chat on all plans; WhatsApp via the Suite.
- Sequences (email, call, SMS) from Pro.
- Territory auto-assignment from Pro.
- Mobile app with check-in ([check-in](https://www.freshworks.com/crm/mobile-apps/check-in-mobilefeature-blog/)).
- Freddy AI: scoring, deal insights, email writing, forecasting insights. The AI agent costs $49 per 100 sessions.
- The 2025-11 sub-processor list includes India.
- Pricing: USD per user/month, annual, Growth $9 / Pro $39 / Enterprise $59 ([pricing](https://www.freshworks.com/crm/suite/pricing/)). Third-party INR is about ₹999 / ₹2,799 / ₹4,999 ([SaaSworthy](https://www.saasworthy.com/product/freshsales/pricing)).

#### HubSpot Sales Hub
- Calling minutes: 500 to 12,000 by tier.
- Sequences, meeting links and forecasting on all paid tiers.
- Pipelines: 15 to 350.
- Breeze agents run on credits.
- WhatsApp inbox needs Marketing or Service Hub Professional.
- 1,700+ marketplace apps.
- **No India data residency**: hosting is US, EU, Canada and Australia ([FAQ](https://knowledge.hubspot.com/account-security/hubspot-cloud-infrastructure-and-data-hosting-frequently-asked-questions?facet1=sales), updated 2026-07-24).
- Pricing: INR per seat/month, Starter ₹585–1,670, Professional ₹7,497–8,330 plus ₹1.25L onboarding, Enterprise ₹12,500 plus ₹2.92L onboarding ([INR pricing](https://www.hubspot.com/pricing/sales?currencyCode=INR)).
- Fall '26 release: Agent Hub GA, Notetaker, auto-quotes ([spotlight](https://www.hubspot.com/company-news/fall-26-spotlight)).

#### Pipedrive
**Feature tiers** ([plans](https://support.pipedrive.com/en/article/what-features-do-the-pipedrive-plans-have))
- All plans: auto call logging, web-to-mobile calling.
- Growth and above: meeting scheduler, email tracking, sequences, forecast view.
- Premium: LeadBooster (chatbot, live chat, web forms), Smart Docs (templates and e-sign).

**Not available:** native WhatsApp, territory management, Indian telephony.

**AI:** Nova meeting intelligence, free on all plans (2026-09, [news](https://www.pipedrive.com/en/newsroom/pipedrive-launches-nova-to-turn-sales-meetings-into-crm-intelligence)); MCP server (2026-06).

**Pricing:** USD per seat/month, annual: Lite $14, Growth $39, Premium $59, Ultimate $79 (captured 2026-10).

#### LeadSquared (general sales CRM)
- Same platform as the education product. Field-force mobile app: offline, check-in, geofencing.
- Plan quotas: webhooks 3 (Pro) vs 30 (Super); build-your-own reports 2 vs 5 per user.
- Pricing: ₹2,500 / ₹5,000 per user/month, billed annually ([plans](https://www.leadsquared.com/sales-crm-plans/)).

### 2.3 What Indian admissions buyers treat as table stakes
These come from vendor-authored buyer guides; I found no neutral guide.
- Capture from every source, including publisher portals (Shiksha, CollegeDunia, CollegeDekho), into one de-duplicated database ([TeleCRM 2026](https://telecrm.in/blog/crm-for-colleges-and-universities/), [Meritto](https://www.meritto.com/blog/top-student-recruitment-crms-for-higher-education-institutions-in-india/)).
- WhatsApp and calling built in ([TeleCRM](https://telecrm.in/blog/crm-for-higher-education/)).
- Automated follow-ups, counsellor allocation and scoring.
- Application, document and payment workflows, with Razorpay and DigiLocker cited ([LS requirements](https://www.leadsquared.com/industries/education/online-college-admission-management-software-features-functional-requirements/)).
- Return on spend reported per lead source, down to enrolment.

### 2.4 DPDP Act 2023 and DPDP Rules 2025 (India's data-protection law)
- The rules were notified on 2025-11-13/14.
- Rule 4 (consent managers) takes effect around **2026-11-13**.
- Core obligations take effect by **2027-05-13** ([PIB](https://static.pib.gov.in/WriteReadData/specificdocs/documents/2025/nov/doc20251117695301.pdf), [Bar & Bench](https://www.barandbench.com/view-point/meity-notifies-final-digital-personal-data-protection-rules-2025)).
- What a CRM needs ([SCC Online](https://www.scconline.com/blog/post/2025/12/26/digital-personal-data-protection-rules-2025-key-highlights/)):
  - consent records for each purpose, with withdrawal;
  - a plain-language notice;
  - logs kept for at least 1 year;
  - breach report to the Data Protection Board within 72 hours;
  - access, correction and erasure requests answered within 90 days;
  - a published contact for the data protection officer (DPO);
  - **verifiable parental consent for anyone under 18** (directly relevant to school leavers);
  - limits on tracking and behavioural monitoring of children.

---

## 3. Feature matrix

**How to read this table:**
- **"Us" column:** P = present, Pa = partial, M = missing. Evidence is in §1.
- **Competitor columns:**
  - LSQ = LeadSquared, MER = Meritto, EE = ExtraaEdge, SFE = Salesforce Education Cloud, ZO = Zoho CRM, FS = Freshsales, HS = HubSpot Sales Hub, PD = Pipedrive.
  - Y = yes (vendor-claimed, sources in §2), a = add-on or higher tier, ~ = partial or via integration, ? = not verified, N = not offered or not found.
- **Source of competitor marks:** vendor pages cited in §2, plus well-known product capabilities where marked. Treat "?" as unknown, not absent.

### 3.1 Lead capture and sources
| Capability | Us | LSQ | MER | EE | SFE | ZO | FS | HS | PD |
|---|---|---|---|---|---|---|---|---|---|
| Web forms with embed | Pa: 10 field types, no file upload or OTP | Y | Y | Y | Y | Y | Y | Y | a (LeadBooster) |
| Landing-page builder | M | Y | ? | ? | ~ | ~ (Zoho LandingPage) | ~ | Y (Marketing Hub) | N |
| Inbound API and webhook | P | Y | Y | Y | Y | Y | Y | Y | Y |
| CSV import with mapping | P | Y | Y | Y | Y | Y | Y | Y | Y |
| Edu publisher connectors (Shiksha, CollegeDunia, CollegeDekho) | M | Y (native Shiksha) | Y (claims 50+) | Y (claims 20+) | N | ~ | N | N | N |
| Meta and Google lead-ads sync | M | Y | Y | Y | ~ | Y | Y | Y | ~ |
| UTM and click-id attribution | Pa | Y | Y | Y | Y | Y | Y | Y | ~ |
| Website visitor tracking | Pa: identified visitors only | Y | ? | ? | Y | Y (SalesIQ) | Y | Y | a |
| Chat widget and chatbot | M | Y | Y | Y (VidyaGPT) | Y (Agentforce) | Y (SalesIQ) | Y | Y | a |

### 3.2 Lead management and dedupe
| Capability | Us | LSQ | MER | EE | SFE | ZO | FS | HS | PD |
|---|---|---|---|---|---|---|---|---|---|
| Configurable duplicate rules, merge and unmerge | P (UI gaps) | Y | Y | ~ (reviewers report duplicates) | Y | Y | Y | Y | Y |
| Rule-based assignment (round robin, weighted, territory field, capacity) | P | Y | Y | Y | Y | Y | Y (Pro) | Y | ~ |
| Lead scoring, rules and ML | P (self-learning) | Y | Y | Y | Y (Einstein) | Y (Zia) | Y (Freddy) | Y | ~ |
| Smart views and lists | P | Y | Y | Y | Y | Y | Y | Y | Y |

### 3.3 Pipeline and opportunities
| Capability | Us | LSQ | MER | EE | SFE | ZO | FS | HS | PD |
|---|---|---|---|---|---|---|---|---|---|
| Multiple pipelines, kanban, per-type stages and fields | P | Y | Y | Y | Y | Y | Y | Y | Y |
| Products and line items, quotes, CPQ, invoices | M (partner invoices only) | ~ | ~ | N | Y | Y | Y | Y | ~ |
| Forecasting and revenue quotas | M | ? | N | N | Y | Y | Y (Ent) | Y | Y |
| Territory management (hierarchy) | Pa (distribution field only) | a | ? | ? | Y | Y (Ent) | Y (Pro) | Y (Ent) | N |

### 3.4 Activities, tasks and calendar
| Capability | Us | LSQ | MER | EE | SFE | ZO | FS | HS | PD |
|---|---|---|---|---|---|---|---|---|---|
| Tasks, queues, SLA, playbooks, recurrence | P | Y | Y | Y | Y | Y | Y | Y | Y |
| Calendar view | P (tasks) | Y | Y | Y | Y | Y | Y | Y | Y |
| Google and Outlook calendar sync | M | Y | ? | ? | Y | Y | Y | Y | Y |
| Meeting scheduler or booking link | M | ? | ~ (counselling booking) | ~ | Y | Y (Bookings) | Y | Y | Y |

### 3.5 Communication
| Capability | Us | LSQ | MER | EE | SFE | ZO | FS | HS | PD |
|---|---|---|---|---|---|---|---|---|---|
| Transactional and bulk email with templates | Pa (SMTP only, plain text, insecure) | Y | Y | Y | Y | Y | Y | Y | Y |
| Email open and click tracking | Pa (counters only) | Y | Y | Y | Y | Y | Y | Y | Y |
| Two-way email sync (Gmail, Outlook) | M | Y | ? | ? | Y | Y | Y | Y | Y |
| WhatsApp Business API, templates and two-way | Pa: generic HTTP send only | Y | Y (Echo live chat) | Y | ~ | Y | Y (Suite) | a (needs Marketing or Service Pro) | N |
| SMS with India DLT | Pa: generic HTTP, no DLT fields | Y | a | Y | ~ | ~ | Y | ~ | N |
| Unified inbox or conversations | M | Y (Converse) | Y | Y | Y | Y | Y | Y | ~ |
| Built-in cloud telephony and click-to-call | P (Plivo only) | Y | a | Y | ~ | ~ (PhoneBridge) | Y | Y | Y |
| Indian telephony providers (Exotel, Knowlarity, Ozonetel) | M (Plivo only) | Y | Y | Y (Exotel, Ameyo) | N | Y | ~ | ~ | N |
| IVR builder, missed-call number | M | ~ | a | Y (IVR product) | N | ~ | ~ | N | N |
| Call centre: queues, dispositions, scripts, recordings | P | Y | Y | Y | Y (Service) | ~ | ~ | ~ | ~ |
| Power or auto dialler for humans | M | ? | a | ? | Y (Dialer) | N | Y (auto-dialer) | N | N |
| Email sequences and cadences | Pa (journeys, no per-rep sequences) | ~ | Y | Y | Y | Y | Y (Pro) | Y | Y |

### 3.6 Marketing automation and journeys
| Capability | Us | LSQ | MER | EE | SFE | ZO | FS | HS | PD |
|---|---|---|---|---|---|---|---|---|---|
| Workflow automation (triggers and actions) | P (about 55 triggers, about 60 actions) | Y | Y | Y | Y | Y | Y | Y | Y |
| Multi-step branching journeys | P (engine; channels limited) | a | Y | Y | Y | Y | Y | a | ~ (Campaigns) |
| Campaign cost and ROI, attribution | P | Y | Y | Y | Y | Y | ~ | Y | N |
| Ad conversions sent back to ad platforms (offline conversions) | M | ? | Y (remarketing audiences) | ? | Y | ~ | ~ | Y | N |

### 3.7 Applications and admissions
| Capability | Us | LSQ | MER | EE | SFE |
|---|---|---|---|---|---|
| Program, campus and intake catalog | Pa (CRUD only) | Y | Y | Y | Y |
| Applicant portal (login, multi-step application, save and resume) | **M** | Y | Y | Y | Y |
| Applicant document upload and verification | Pa (staff only) | Y | Y (DocVerify) | Y | Y |
| Online fee payment (application, registration, tuition), receipts | **M** | Y | Y (Collexo, EMI) | Y | ~ |
| Offer and admission letters, e-sign, accept or decline | **M** (tables only) | ~ (Document Designer) | ~ (custom PDFs) | ? | Y |
| Enrolment handoff to ERP, SIS or LMS | **M** | ~ | Y (ERP connector) | ? | Y |
| Eligibility rules | Pa | ? | Y | ? | Y |
| Entrance test, GD-PI or interview scheduling and scoring | M | ? | a | Y (video GD-PI) | ~ |
| Counselling sessions and counsellor workspace | **M** (placeholder) | Y | Y | Y | Y |
| Scholarships | Pa (catalog rule only) | ? | ? | ? | Y (Financial aid) |
| Agent/partner/channel-partner portal | Pa (partner logins, payouts; no lead registration) | Y | Y | Y (overseas CRM) | ~ |
| Publisher or aggregator portal (lead suppliers see their own leads) | M | Y | ? | ? | N |
| Parent/guardian records and consent | M | ? | ? | ? | ~ |

### 3.8 Reporting and analytics
| Capability | Us | LSQ | MER | EE | SFE | ZO | FS | HS | PD |
|---|---|---|---|---|---|---|---|---|---|
| Inbuilt reports and dashboards | P (about 50) | Y | Y | Y | Y | Y | Y | Y | Y |
| Custom report builder, schedules, PDF | P | Y (quota-limited) | Y | Y | Y | Y | Y | Y | Y |
| Semantic metrics, calculated metrics, annotations, anomaly detection | P | ? | ? | ? | Y (Tableau) | Y (Zia) | ~ | ~ | N |
| Admissions funnel by intake, course and campus; fee collection | M | Y | Y | Y | Y | — | — | — | — |

### 3.9 AI
| Capability | Us | LSQ | MER | EE | SFE | ZO | FS | HS | PD |
|---|---|---|---|---|---|---|---|---|---|
| Generative copilot (drafts, Q&A, NL→report) | P (bring your own LLM) | Y | Y (Mio) | Y (Vidya AI) | Y | Y (Zia) | Y | Y | Y |
| AI voice agent (outbound and inbound, Indian languages) | P (on hold, prod bug) | Y (Invorto) | Y (Mio AI Voice) | N | ~ | ~ | N | ~ | N |
| AI call or meeting summaries for human calls | M | Y (NoteSpark) | ? | ? | Y | Y | Y | Y (Notetaker) | Y (Nova) |
| Website or portal AI agent | M | Y | Y | Y | Y | Y | Y | Y | ~ |
| Next-best action | P | ? | ? | ? | Y | Y | ~ | ~ | ~ |

### 3.10 Mobile
| Capability | Us | LSQ | MER | EE | SFE | ZO | FS | HS | PD |
|---|---|---|---|---|---|---|---|---|---|
| Native iOS and Android app | M (responsive web and PWA manifest) | Y | Y | Y | Y | Y | Y | Y | Y |
| Auto call logging from the phone SIM | M | Y | Y | Y | N | ~ | ~ | ~ | Y |
| Offline mode, check-in, geo | M | Y | ? | ? | Y | Y | Y (check-in) | ~ | ~ |

### 3.11 Integrations, marketplace and API
| Capability | Us | LSQ | MER | EE | SFE | ZO | FS | HS | PD |
|---|---|---|---|---|---|---|---|---|---|
| Public REST API with docs | Pa (no docs) | Y | Y | Y | Y | Y | Y | Y | Y |
| Outbound webhooks | P | Y (3–30 by plan) | Y | Y | Y | Y | Y | Y | Y |
| Marketplace with ready connectors | Pa (framework, 1 native connector) | Y | ~ | ~ | Y (AppExchange) | Y | Y | Y (1,700+) | Y (400+) |
| Zapier, Make or Pabbly | M | Y | ? | ? | Y | Y | Y | Y | Y |
| Payment gateway (Razorpay) | M | Y | Y | Y | ~ | Y | ~ | Y | ~ |

### 3.12 Administration, security and compliance
| Capability | Us | LSQ | MER | EE | SFE | ZO | FS | HS | PD |
|---|---|---|---|---|---|---|---|---|---|
| Roles, field-level security, record scope | P | Y | Y | Y | Y | Y | Y | Y (Ent) | Y |
| MFA, session control, IP restriction, audit log | P | Y | Y | ? | Y | Y | Y | Y | Y |
| SSO (SAML/OIDC, Google login) | **M** | Y | Y | ? | Y | Y | Y | Y (Ent) | Y |
| SCIM | P | ? | ? | ? | Y | ~ | ? | Y | N |
| India data residency | P (self-hosted India VPS) | ? | ? | ? | ? | Y | ~ | **N** | ? |
| DPDP tooling (notice, purpose consent, minors, rights within 90 days) | Pa (consent and DSR basics) | ? | claims page | ? | ? | ? | ? | ? | ? |
| ISO 27001 or SOC 2 attestation | M (none) | Y (ISO) | Y (ISO, SOC 2 T1) | ? | Y | Y | Y | Y | Y |
| Sandbox workspace | Pa | ? | ? | ? | Y | Y (Ent) | ~ | Y (Ent) | N |

### 3.13 Customisation
| Capability | Us | LSQ | MER | EE | SFE | ZO | FS | HS | PD |
|---|---|---|---|---|---|---|---|---|---|
| Custom fields | P | Y | Y | Y | Y | Y | Y | Y | Y |
| Custom objects or modules | M | Y (Mavis custom DB) | ? | ? | Y | Y | Y | Y (Ent) | N |
| Validation rules, dependent picklists | M | Y | Y | ? | Y | Y | ~ | ~ | ~ (required fields) |
| Page layouts per record type, process enforcement (Blueprint-like) | Pa (per opportunity type fields and stages) | Y | Y | ? | Y | Y | ~ | ~ | N |

### 3.14 Collaboration
| Capability | Us | LSQ | MER | EE | SFE | ZO | FS | HS | PD |
|---|---|---|---|---|---|---|---|---|---|
| @mentions and notifications | M (column only) | Y | ? | ? | Y (Chatter) | Y | Y | Y | Y |
| Approvals (internal objects: payouts, campaigns, exports, models) | P | Y | ? | ? | Y | Y (Ent) | ~ | Y | N |
| Configurable approval processes (discount, fee waiver, scholarship) | M | ? | ? | ? | Y | Y | ~ | ~ | N |
| Slack or Teams notifications | M | ~ | ? | ? | Y | Y (Cliq) | Y | Y | Y |

### 3.15 Service desk, gamification and localisation
| Capability | Us | LSQ | MER | EE | SFE | ZO | FS | HS | PD |
|---|---|---|---|---|---|---|---|---|---|
| Service desk (cases, SLA, email-to-case, CSAT, knowledge base) | P | ~ | ~ | ? | Y (Service Cloud) | ~ (Desk) | ~ (Freshdesk) | a (Service Hub) | N |
| Public help centre | M | ? | ? | ? | Y | Y | Y | a | N |
| Gamification (points, badges, leaderboard, rewards) | P | ~ | N | N | ~ | Y (Motivator) | ~ | ~ | ~ |
| Partner commissions, payouts, invoices, disputes | P | ? | ? | ? | ~ | ~ (Incentives) | N | N | N |
| UI in Indian languages | M | ? | ? | ? | Y | Y | Y | Y | Y |
| Multi-currency | M (INR only) | Y | ? | ? | Y | Y | Y | Y | Y |

---

## 4. Must-haves that are missing or partial (prioritised)

**Priority levels:**
- **P0** = an education buyer rejects the product or stalls in the demo without it.
- **P1** = needed within the first quarter after launch.
- **P2** = later.

**Effort:** S (up to 1 week), M (2–4 weeks), L (1–2 months), XL (more than 2 months), for one experienced developer.

### P0 — launch blockers for education buyers

**MH-1 · WhatsApp Business API with two-way conversations on the lead.** Status: **Partial** (send-only through a generic HTTP connector; no BSP, no templates, no replies). Effort **L**.
- **Why:** WhatsApp is the main channel for Indian applicants and parents. Every education competitor sells it (LSQ Converse, Meritto Echo, ExtraaEdge), and buyer guides list it as table stakes (§2.3).
- **What good looks like:**
  - Connect Meta Cloud API directly or a BSP (Gupshup, Interakt, WATI) from a form, with no raw JSON.
  - Sync approved templates from Meta, including category, header media, buttons and variables mapped to lead fields.
  - Send from the lead page, automations, journeys and campaigns.
  - Inbound messages appear on the lead timeline and in a conversation list. The 24-hour session window is enforced.
  - Opt-out keywords (STOP) suppress further sends automatically.
  - Delivery and read receipts update the message.
  - Unknown numbers create a lead and go to the distribution rules.
- **Dependencies:** round-2 plan §4 channel data model; encrypted secrets; provider webhook signature checks.

**MH-2 · Production-grade email and SMS (India DLT).** Status: **Partial**. Effort **M–L**.
- **Why:**
  - The current SMTP client sends passwords without TLS and only sends plain text.
  - Delivery webhooks are spoofable and never update the message.
  - Indian SMS without DLT entity, template and header IDs is rejected by operators.
  - Bulk email from a home-grown client will hurt deliverability.
- **What good looks like:**
  - Email adapters: ZeptoMail, Amazon SES or SendGrid, plus SMTP with STARTTLS.
  - HTML templates with a WYSIWYG editor, preview with a real record, and test send.
  - Tracking pixel and link redirect for opens and clicks.
  - Signed delivery webhooks; bounces and complaints suppress automatically.
  - SMS adapters: MSG91, Gupshup, Kaleyra, with DLT template-ID mapping and segment counts.
  - Provider priority and failover.
- **Dependencies:** the same channel redesign as MH-1.

**MH-3 · Education lead-source connectors and ad lead sync.** Status: **Missing**. Effort **M** for the framework plus **S** per source.
- **Why:**
  - Paid aggregators (Shiksha, CollegeDunia, CollegeDekho, Careers360) and Meta/Google lead ads are the largest enquiry sources for Indian institutions.
  - Meritto claims 50+ portals, ExtraaEdge 20+, and LSQ has a native Shiksha connector. Manual CSV upload loses speed-to-lead.
- **What good looks like:**
  - A per-source inbound endpoint with its own token, which the portal account manager can be given.
  - A field-mapping UI per source.
  - Meta Lead Ads and Google Ads lead-form webhooks via OAuth.
  - An email-parser inbox for portals that only send emails.
  - Every lead is stamped with source, sub-source, campaign and publisher.
  - Duplicates are handled by the existing rules, with a "duplicate from publisher X" report to support CPL disputes.
  - A per-source health tile.
- **Dependencies:** connector registry and OAuth (round-2 plan §9.2); UTM and click-id first-class fields.

**MH-4 · Applicant self-service portal.** Status: **Missing**. Effort **XL** (MVP **L**).
- **Why:** Every education CRM competitor has one (LSQ Admission Portal, Meritto, ExtraaEdge, Salesforce). Institutions run their whole application cycle through it. Without it, the product is a "pre-application CRM" only.
- **What good looks like:**
  - Applicant signs in with mobile or email OTP.
  - Branded portal per workspace.
  - Choose program, campus and intake from the catalog.
  - Multi-section application form with save-and-resume.
  - Upload each checklist document (re-using the existing review flow).
  - See application status, stage and pending items.
  - Pay fees (MH-5) and download receipts and offer letters.
  - A parent or guardian co-access option.
  - Every action is written to the lead and application timeline.
- **Dependencies:** MH-5; MH-6 form engine; channels for OTP (SMS or WhatsApp); DPDP consent (MH-9).

**MH-5 · Online fee payments and fee milestones.** Status: **Missing** (only an `ApplicationPaymentMilestone` table). Effort **L**.
- **Why:** Application and registration fees are where admissions revenue is realised. Buyer guides name Razorpay explicitly (§2.3), and Meritto built a whole product (Collexo) for this.
- **What good looks like:**
  - Razorpay first, then PayU and Cashfree.
  - Fee plan from the catalog generates milestones (application, registration, tuition instalments), with scholarship adjustment.
  - Payment links sent over WhatsApp, SMS or email.
  - Signed gateway webhooks mark milestones paid and create a receipt PDF.
  - Automation triggers: fee due, fee paid, payment failed.
  - Refund state, reconciliation export, and a fee collection report.
- **Dependencies:** connector framework (webhook with the provider's own signature); channels; application lifecycle (MH-7).

**MH-6 · Form builder upgrade.** Status: **Partial**. Effort **M**.
- **Why:** Enquiry forms are the top of the funnel. Today forms lack file upload, OTP verification (fake-number spam is a top complaint in India), CAPTCHA, a consent checkbox, and dependent course/campus/intake pickers.
- **What good looks like:**
  - New field types: file upload, consent with a versioned notice, OTP-verified phone, CAPTCHA, signature, payment (via MH-5).
  - Catalog-driven dependent dropdowns (program → specialization → campus → intake), state → city.
  - Hidden capture of UTM, gclid, fbclid and referrer.
  - Duplicate rules applied on submit, with an optional "you already applied — log in" response.
  - Spam score.
- **Dependencies:** consent model (MH-9); dependent picklists (MH-18).

**MH-7 · Admissions lifecycle wiring: conversion, automations and reports.** Status: **Partial** (applications exist, but are isolated). Effort **M–L**.
- **Why:** Admissions directors buy on the funnel: enquiry → application → document complete → fee paid → offer → enrolled, sliced by intake, program, campus, source and counsellor. Today none of the application events reach automations or reports.
- **What good looks like:**
  - "Convert to application" from a lead or opportunity, keeping attribution, owner, partner and history.
  - Application triggers: created, stage changed, document uploaded/verified/rejected, fee due/paid, offer issued/accepted, enrolled, withdrawn.
  - Application actions: change stage, request document, send fee reminder to the **applicant**.
  - Inbuilt admission reports: funnel by intake and source, document pendency, fee collection, stage ageing, yield, counsellor-to-enrolment conversion.
- **Dependencies:** checklist M12 items; channels for applicant reminders.

**MH-8 · Indian cloud telephony adapters.** Status: **Partial** (Plivo only). Effort **M** per provider.
- **Why:** Most Indian institutions already have Exotel, Knowlarity, Ozonetel, MCube, MyOperator or Tata Smartflo contracts and numbers. "Switch to Plivo" is a sales blocker.
- **What good looks like:** Native adapters for at least Exotel and one of Knowlarity, Ozonetel or MCube, each with:
  - click-to-call, inbound screen-pop and routing to the owner;
  - signed callbacks;
  - recordings and dispositions;
  - the same call-centre features that Plivo gets today.
- **Dependencies:** connector registry; the telephony provider abstraction (checklist M15).

**MH-9 · DPDP compliance pack.** Status: **Partial** (consent flags, lawful basis, consent history, export and delete requests exist). Effort **M**.
- **Why:**
  - The DPDP Rules 2025 consent-manager rule took effect around 2026-11-13. Core obligations take effect by 2027-05-13.
  - Universities' RFPs already ask about DPDP.
  - **Applicants under 18 need verifiable parental consent**, which matters directly for school leavers.
- **What good looks like:**
  - A versioned privacy notice shown on forms and the portal.
  - Consent per purpose (counselling calls, marketing, sharing with partners), with the timestamp and the notice version.
  - Age capture with a parental-consent flow for minors, and limited tracking for minors.
  - A data-principal request portal with a 90-day SLA tracker.
  - An erasure workflow with the 48-hour prior notice.
  - A breach register with a 72-hour Board-report checklist.
  - Published grievance or DPO contact.
  - Logs kept at least 1 year.
  - A ready-to-sign DPA template.
- **Dependencies:** forms (MH-6), portal (MH-4), channels.

**MH-10 · Trust and security hygiene before onboarding customers.** Status: **Partial**. Effort **M**.
- **Why:** Security questionnaires from universities will expose these gaps:
  - provider, integration and API-key secrets are stored as plain text;
  - SMTP sends passwords without TLS;
  - communication webhooks are spoofable;
  - sandbox workspaces still send real messages;
  - there is no ISO or SOC 2 attestation.
- **What good looks like:**
  - All secrets encrypted with the existing `secret-encryption.ts`.
  - Provider signature verification everywhere.
  - Sandbox outbound sink and banner.
  - A security whitepaper covering India hosting, RLS, MFA, audit and backups.
  - Start ISO 27001 readiness (a process, P2).
- **Dependencies:** none.

### P1 — within the first quarter

**MH-11 · Counsellor mobile app (Android first) with SIM call logging.** Status: **Missing** (responsive web only). Effort **XL** (MVP **L**).
- **Why:** Indian telecalling teams often call from company SIMs. LSQ, Meritto and ExtraaEdge all advertise auto call logging, and LSQ adds offline mode and check-in.
- **What good looks like:**
  - Android app (React Native or Capacitor on the existing APIs).
  - Today's follow-ups and lead search; click-to-call via the SIM.
  - **Calls logged automatically** against matching leads, with duration and an optional recording upload.
  - Post-call disposition prompt; WhatsApp send.
  - Push notifications for new assignments; offline queue.
- **Dependencies:** push notifications; API hardening for mobile tokens.

**MH-12 · Counselling workspace basics.** Status: **Placeholder** (module M14 0/20). Effort **L**.
- **Why:** Counsellors are the primary daily users. Competitors sell "counsellor productivity" and allocation by course or language.
- **What good looks like:**
  - An education field pack on the lead: education history, marks, entrance exams, budget, preferred program, campus and intake, parent or guardian.
  - Log a counselling session (call, meeting, video, WhatsApp) with objections and recommended programs.
  - A readiness checklist and a "My day" counsellor home.
  - Handoff with notes; an objection-reasons report.
  - Session booking links (see GH-5).
- **Dependencies:** catalog; MH-18 dependent picklists.

**MH-13 · SSO with Google and Microsoft (OIDC), then SAML.** Status: **Missing**. Effort **M**.
- **Why:** Universities run on Google Workspace or M365. Salesforce, Meritto (Okta, Azure AD), Zoho and HubSpot Enterprise all offer SSO. SCIM already exists, so SSO is an odd omission.
- **What good looks like:** A per-workspace IdP configuration, just-in-time provisioning tied to SCIM roles, enforced SSO with a break-glass admin, and MFA delegated to the IdP.
- **Dependencies:** an OAuth/OIDC client (shared with the connector work).

**MH-14 · Offer and admission letters with e-sign and accept/decline.** Status: **Shell-only** (tables only). Effort **L**.
- **Why:** An offer is the conversion event for applications. Institutions currently produce letters by mail merge.
- **What good looks like:**
  - Letter templates with merge fields and conditional clauses.
  - PDF generation (re-using `invoice-pdf.tsx` / `report-pdf.tsx` patterns).
  - Conditional offers with conditions; send via portal, email or WhatsApp.
  - The applicant accepts or declines in the portal; optional e-sign (Leegality or Digio).
  - Deferral, withdrawal and refund states; full audit trail.
- **Dependencies:** MH-4, MH-5, MH-7.

**MH-15 · Google and Microsoft calendar and email sync, plus meeting invites.** Status: **Missing**. Effort **L**.
- **Why:** Standard in every general CRM benchmarked (Zoho, Freshsales, HubSpot, Pipedrive). This is the biggest gap for the "usable as a general SMB CRM" goal.
- **What good looks like:**
  - Two-way calendar sync for meetings and tasks; `.ics` invites with a Meet or Teams link.
  - Gmail or Outlook emails logged to matching leads; send from the rep's own mailbox.
- **Dependencies:** OAuth token store (round-2 plan §9.2).

**MH-16 · Notifications beyond the bell, and @mentions.** Status: **Partial**. Effort **S–M**.
- **What good looks like:**
  - Email and web-push per notification category, plus a daily digest.
  - An @-picker in notes that notifies the mentioned user (the column already exists).
  - Slack and Teams channel alerts (optional).
- **Source:** round-2 plan G2, H2.

**MH-17 · Agent and channel-partner lead registration and performance.** Status: **Partial**. Effort **M**.
- **Why:** Study-abroad consultants, online-degree aggregators and universities using recruitment agents need this. LSQ and Meritto both sell agent management.
- **What good looks like:**
  - A partner portal page to register a student, with duplicate check and a protection window.
  - Partners see the status of their own students.
  - A partner performance dashboard covering registrations, applications, enrolments and commission due. Commission and payouts already exist.
  - Partner KYC documents.
- **Dependencies:** checklist M13; application conversion (MH-7).

**MH-18 · Data-model ergonomics: dependent picklists, validation rules and an education field pack.** Status: **Missing**. Effort **M**.
- **Why:** Admins expect to say "Specialization depends on Program" and "12th % must be 0–100". Zoho, LSQ and Salesforce all offer this.
- **What good looks like:**
  - Dependent picklists on custom fields.
  - Validation rules (required-if, range, regex, cross-field) enforced in the UI, API and imports.
  - A one-click "Education starter pack" of fields, statuses, stages, dispositions and reports.
- **Dependencies:** none.

**MH-19 · Targets, quotas and forecasting.** Status: **Missing**. Effort **M**.
- **Why:**
  - Education: admission targets per counsellor, team, program and intake.
  - General SMB: revenue quota and forecast, which HubSpot, Zoho, Freshsales and Pipedrive all include.
- **What good looks like:** Targets by user, team, period and metric (enrolments, fee collected, revenue). An attainment widget and leaderboard (gamification already exists). Weighted pipeline forecast with commit and best-case categories.

**MH-20 · API reference and automation-platform listings.** Status: **Partial**. Effort **S–M**.
- **What good looks like:**
  - A generated OpenAPI reference page for v1.
  - Zapier, Pabbly Connect and Make apps with "new lead / stage changed" triggers and "create lead / add note" actions.
  - Pabbly matters in particular for Indian SMBs.
- **Source:** round-2 plan G7, §9.3.

**MH-21 · Products, quotes and invoices (CPQ-lite) for general SMB.** Status: **Missing** (partner invoices only). Effort **M**.
- **Why:** For the general SMB positioning, quotes are a core feature of Zoho, Freshsales and HubSpot.
- **What good looks like:**
  - Products and price book, opportunity line items with discount and GST.
  - Quote PDF with approval when the discount exceeds a threshold.
  - Convert to invoice, and push to Tally or Zoho Books.

### P2

- **MH-22 · UI localisation:** Hindi first, then regional languages (L).
- **MH-23 · Multi-currency:** opportunities and fees, needed for study-abroad (M).
- **MH-24 · Custom objects** (XL).
- **MH-25 · Landing-page builder** (L); can be partly replaced by hosted forms plus a template gallery.
- **MH-26 · Public help centre and knowledge-base articles for applicants** (M).
- **MH-27 · ISO 27001 certification** (process work, several months).
- **MH-28 · Entrance test, GD-PI or interview scheduling and scoring** (L): needed by MBA, design and medical colleges.

---

## 5. Good-to-haves (delighters), ranked by delight against effort

Scores: delight (D) and effort (E), each 1–5. Higher D is better; lower E is cheaper. "Leverage" names what already exists in the code.

| # | Delighter | D | E | Leverage and notes | Status |
|---|---|---|---|---|---|
| GH-1 | **WhatsApp-first counsellor inbox**: shared queue, auto-assign to the lead owner, unread and SLA badges, quick replies, template picker, AI-suggested reply | 5 | 3 | Built on MH-1. Snippets, distribution engine, task SLA and the AI draft endpoint already exist. | Missing |
| GH-2 | **AI summaries of human calls**: transcript, summary, next step and auto-filled disposition after each recorded call | 5 | 2 | The voice bot already runs Groq Whisper plus an LLM summary; the `TelephonyCallLog.transcript` column is waiting. Competitors: LSQ NoteSpark, HubSpot Notetaker, Pipedrive Nova. | Missing |
| GH-3 | **Speed-to-lead autopilot**: within 60 seconds of a new enquiry, send a WhatsApp greeting and have the voice bot call (or ring the counsellor); escalate if not reached. Includes a **missed-call number** (missed call creates a lead and a callback). | 5 | 2 | The voice bot "instant call on new enquiry" trigger exists, as do Plivo numbers and automations. The missed-call part needs a Plivo inbound hang-up handler. | Partial |
| GH-4 | **AI chat widget on the website and WhatsApp bot** that answers fee, eligibility and course questions from the knowledge base and captures the lead | 4 | 3 | The voice bot's knowledge base (documents, Q&A, catalog, web pages, multilingual-e5 RAG) can be reused for text. Competitors: Meritto Mio, ExtraaEdge VidyaGPT, LSQ chatbot. | Missing |
| GH-5 | **Counselling and meeting booking links**: a public slot page per counsellor or team with Meet, Zoom or Teams links, reminders over WhatsApp, and a no-show follow-up | 4 | 3 | Task calendar, agent availability and the holiday calendar exist. Depends on calendar sync (MH-15) for the best version. | Missing |
| GH-6 | **Power or progressive dialler** for call campaigns: the next lead is dialled automatically after the disposition, with a wrap-up timer | 4 | 2 | Call campaigns, queues, dispositions and Plivo click-to-call exist; agents currently pull calls one at a time. | Partial |
| GH-7 | **Closed-loop ROI to enrolment**: cost per enrolment by publisher, campaign and ad; send "applied" and "enrolled" back to Google Ads and the Meta Conversions API | 4 | 3 | Campaign and lead-source ROI reports, cost entries and the attribution explorer exist. Needs click ids (MH-3, MH-6). | Partial |
| GH-8 | **Publisher quality scorecard and dispute pack**: per-aggregator duplicate rate, contactability, application and enrolment rate; one-click "duplicate/invalid lead" export for CPL credit | 4 | 2 | Dedupe engine, telephony signals and inbuilt reports exist. Pairs with MH-3. LSQ's Publisher Portal is the closest equivalent. | Missing |
| GH-9 | **Student referral programme**: tracked referral links per student or alumnus, reward points or cash via the existing payouts, a referral leaderboard | 4 | 2 | Gamification, rewards, payouts, partner invoices and forms are all present, which makes this cheap and unique. | Missing |
| GH-10 | **Email tracking plus per-rep sequences**: multi-step email, WhatsApp, call-task sequences that stop on reply | 3 | 3 | The journeys engine exists; needs a rep-owned sequence UI and reply detection (MH-15). | Partial |
| GH-11 | **Parent view and updates**: WhatsApp status updates to a parent with consent; parent co-login in the portal | 4 | 2 | After MH-4 and MH-9 | Missing |
| GH-12 | **DigiLocker document fetch and pincode auto-fill** | 3 | 3 | Document checklist and review exist | Missing |
| GH-13 | **Applicant NPS and CSAT** after counselling and after admission | 3 | 1 | Reuse the case-survey public page (`src/app/case-survey/[id]`) | Partial |
| GH-14 | **Counsellor "My day" AI briefing**: hot leads, overdue follow-ups, suggested next actions, daily target progress | 4 | 2 | The next-best-action engine, scoring, copilot and task queues exist | Partial |
| GH-15 | **Smart routing by language, program skills and live availability** | 3 | 1 | The distribution engine already supports conditions, capacity and availability; add skill tags and language | Partial |
| GH-16 | **LMS, SIS and ERP handoff on enrolment** (Moodle, Canvas, Google Classroom, education ERPs) | 3 | 4 | Needs MH-7 and the connector framework | Missing |
| GH-17 | **Territory hierarchy** (region → zone → city) with roll-up reports | 3 | 3 | The distribution territory field exists | Partial |
| GH-18 | **Slack and Teams alerts** (hot lead, SLA breach, deal won) | 2 | 1 | Notifications and outbound webhooks exist | Missing |
| GH-19 | **Counsellor contests**: time-boxed contests on enrolments or calls, with rewards | 4 | 1 | Gamification rules, badges, leaderboard and redemptions exist. Mostly a UI and template exercise. | Partial |
| GH-20 | **Offline-capable PWA** (read recent records, queue notes) | 2 | 3 | Manifest exists; no service worker | Missing |

---

## 6. Differentiators already present (for sales material)

| Differentiator | What we have (evidence) | How it compares |
|---|---|---|
| **AI voice agent in Hindi, English and Hinglish** for speed-to-lead, enquiry qualification, inbound answering, retries and live transfer to the owner then the team | `voice-bot/`, `src/lib/server/voice-bot-*.ts`, migrations 0142–0147. Uses RAG over documents, Q&A, the catalog and web pages; per-bot field mapping into custom fields; transcript, summary and outcome on the activity; daily limits, calling hours and holidays; campaigns dialled by the bot. | LSQ has Invorto and Meritto launched Mio AI Voice (2025-12), so this is **parity with the leaders, not unique**. It is ahead of ExtraaEdge, Zoho, Freshsales and Pipedrive. The edge is that it is **included and cheap to run** (free-tier speech; Plivo is the only spend) and can use the tenant's own knowledge. **The production test-call bug must be fixed before demoing.** |
| **Partner commissions, payouts, invoices and disputes** | migrations 0001–0005, 0034, 0106; `src/lib/server/{commission,payouts,partner-invoices,payout-disputes}.ts` | No education CRM benchmarked advertises a built-in commission ledger with payout cycles and partner invoices. This is strong for **online-degree aggregators and study-abroad agencies** that pay sub-agents. |
| **Gamification**: points rules, badges, leaderboard, rewards catalogue and redemptions | `src/lib/server/{gamification,badges,leaderboard}.ts`, `src/app/dashboard/{leaderboard,my-points}` | Only Zoho (Motivator) is comparable. Education CRMs show productivity reports, not motivation loops. |
| **Self-learning predictive scoring and next-best action** (logistic regression plus a gradient-boosted model in a Python service, with model approval) | `ml-service/`, `src/lib/server/{self-learning-scoring,next-best-action}.ts` | Comparable to Zia, Freddy and Einstein. Ahead of the claims made by Indian education CRMs ("intent scoring"). Explainability and model governance (approvals) is a selling point. |
| **Distribution engine** with simulation, quotas, capacity, availability and a fairness report | `src/lib/server/distribution-engine.ts`, `src/app/api/assignment/simulate` | Simulation and fairness reporting are rare. Sell it as "provably fair lead allocation" to counsellor teams, where allocation fairness is a common complaint. |
| **Call-centre depth**: queues, dispositions framework, scripts, recordings governance, agent capacity, DND, telephony scoring signals | migrations 0047–0054 | On par with LSQ and ExtraaEdge for the call centre itself. Limited by having only one telephony provider (MH-8). |
| **Analytics layer**: about 50 inbuilt reports, semantic and calculated metrics, anomaly detection, annotations, scheduled PDFs, natural language to report | `src/lib/server/inbuilt-reports.ts`, migrations 0086–0093 | Beyond LSQ's plan quotas (LSQ Pro allows 2 custom reports per user). Sell as "unlimited custom reports". |
| **Service desk included**: cases, SLA, email-to-case, CSAT, knowledge base | migrations 0038, 0084 | Education CRMs do not bundle student-support ticketing (Salesforce sells Service Cloud separately). Useful for post-admission student queries. |
| **Admissions guard rails**: document and eligibility stage gates; financial-year-aware application numbering | migrations 0110–0115 | A credible differentiator for compliance-minded registrars, once the portal (MH-4) exists. |
| **Enterprise governance**: field-level permissions, privileged-action approvals, audit review workflows, SCIM, MFA, IP rules, export approvals for sensitive fields | migrations 0073–0081 | Above the governance that mid-market Indian education CRMs advertise. |
| **India data residency and modular pricing**: self-hosted on an India VPS; per-tenant module entitlements with dependency checks and health badges | `src/app/platform-admin/**`, `migrations/0037,0118–0122` | HubSpot has **no India hosting**. Module entitlements make à-la-carte bundles (e.g. "Admissions" vs "Sales") easy to sell. |

---

## 7. Positioning notes

### 7.1 Where the product can win

1. **Online-degree aggregators, ed-tech sales teams and study-abroad consultancies.** These are telecalling-heavy, partner and sub-agent-heavy, and driven by incentives. The bundle here is: call centre, voice bot, distribution fairness, gamification, partner commissions and payouts. No Indian education CRM offers that whole set out of the box. The repo's voice-bot knowledge docs for Online Manipal, MUJ and SMU show this is already the first customer profile. Pre-application work matters more than the full admissions portal for these buyers, so **MH-1, MH-2, MH-3, MH-8 and the voice-bot fix are enough to sell to them**.
2. **Mid-size private colleges and universities (1k–20k applications a year)** that find Meritto's price ($8k–$55k a year by application band) or LeadSquared's (₹2,500–5,000 per user per month plus separate marketing automation) too high. This segment needs **MH-4 to MH-7** (portal, payments, forms, lifecycle) before it will buy.
3. **General SMB sales teams in India** that want WhatsApp and telephony in one CRM with India hosting. HubSpot lacks India hosting, and needs Marketing or Service Hub Pro for its WhatsApp inbox. Pipedrive has no native WhatsApp. Zoho is the price anchor at ₹800–2,600 per user per month. To win here, the product needs MH-15 (calendar and email sync), MH-19 (forecasting) and MH-21 (quotes).

### 7.2 Pricing hints

These are derived from §2 and are not a recommendation the owner has confirmed.
- To undercut LeadSquared Pro (₹2,500), a per-user price around **₹1,200–2,000 per user per month with WhatsApp and calling included** is attractive. Messaging and calling would be billed as pass-through credits, the way Meritto does it.
- For institutions, an application-volume tier like Meritto's avoids per-seat friction for large counselling teams.

### 7.3 Where not to compete yet
- Large universities that need SIS, ERP and LMS integration, financial aid, transfer credit, and Salesforce-grade customisation such as custom objects and sandboxes.
- Field-force-heavy teams that need offline mobile and check-in.

### 7.4 Top 10 gaps to close before launch

| # | Gap | Status | Ref | Effort |
|---|---|---|---|---|
| 1 | WhatsApp Business API (Meta Cloud plus Gupshup, Interakt or WATI) with templates and two-way conversations on the lead | Partial | MH-1 | L |
| 2 | Production email (SES or ZeptoMail, TLS, HTML, tracking, bounce suppression) and SMS with DLT | Partial | MH-2 | M–L |
| 3 | Lead-source connectors: Shiksha, CollegeDunia, CollegeDekho, Careers360, Meta and Google lead ads, email-parser inbox | Missing | MH-3 | M + S per source |
| 4 | Fix the voice-bot production bug ("Invalid URL" on test call) and run real calls, so the headline differentiator can be demoed | Blocked | §6 | S |
| 5 | Form upgrade: OTP, file upload, consent, dependent catalog pickers, click-ids | Partial | MH-6 | M |
| 6 | Applicant portal MVP: OTP login, application form, document upload, status | Missing | MH-4 | L |
| 7 | Razorpay fee payments and milestones with receipts | Missing | MH-5 | L |
| 8 | Admissions lifecycle wiring: lead→application conversion, application automations, admissions funnel reports | Partial | MH-7 | M–L |
| 9 | Exotel (plus one more Indian telephony provider) adapter | Partial | MH-8 | M |
| 10 | Trust and DPDP pack: encrypt secrets, signed webhooks, sandbox sink, versioned notice and purpose consent, parental consent for minors, data-principal request SLA | Partial | MH-9, MH-10 | M |

**Suggested sequencing:**
1. Items 4 and 10 (trust and the demo-able differentiator).
2. Items 1, 2 and 3 (the channel and connector foundation is shared, so build it once).
3. Items 5 and 9.
4. Items 6, 7 and 8 (the admissions suite).

With 2–3 developers, items 1–5, 9 and 10 make an aggregator- and telecaller-ready launch in about 8–10 weeks. The admissions suite (items 6–8) is a further 8–12 weeks.

### 7.5 Caveats
- Competitor capabilities are mostly vendor-claimed; see the notes in §2.
- Effort figures are rough and assume one experienced developer on the existing codebase.
- I did not load-test the product at the "few million leads" scale.
