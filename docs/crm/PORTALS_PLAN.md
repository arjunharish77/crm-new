# Student portals: plan, requirements and research

Status: **approved by the owner on 30 Dec 2026, built the same night; locally tested, reviewed** (nothing committed or deployed). What was built and how it works: [portals](modules/portals.md).

## Owner decisions (30 Dec 2026)

The whole module is built in one go: page format, student side, builder, staging and live, client domains, payments, SMS and MCP. Offer letters stay parked. Migrations from 0220 are approved for disposable databases only; production, commit, deploy, AWS changes, real messages and real payments each need their own yes.

1. **Sign-in:** each portal chooses email with WhatsApp or SMS as an extra, email or phone (either is enough), or email only. Codes, no passwords.
2. **SMS connector now:** MSG91, Plivo, Twilio and a generic HTTP provider, with DLT fields.
3. **Gateways:** all five (Razorpay, Cashfree, PayU, Stripe, Juspay). Each stays "not tried with a real account" until the owner tries it.
4. **Refunds:** configurable per workspace: a second person approves (the start setting), admins alone, or a limit decides.
5. **Publishing to live and putting back an older live version:** workspace admins only. Never an AI app.
6. **CRM records:** a lead at sign-up (found or created, assigned), the application as soon as the student starts it, shown as in progress.
7. **Partners:** configurable per portal: not allowed (the start setting), partner link only, partner fills and the student confirms, partner submits alone.
8. **Languages:** the page format holds several languages; English first, clients type translations.
9. **After a payment:** a numbered PDF receipt; a workspace can switch on GST per fee and gets a tax invoice with its own series.
10. **Questions from students:** configurable per portal: a case (the start setting where Service desk is on) or a chat on the application.
11. **Two packs:** education (programmes and applications) and a general request pack (lead and opportunity), so other industries can follow without changing the base.
12. **Same server and database** for all industries for now, until clients and users grow or the VPS fills up.

Defaults told to the owner: unfinished applications are never deleted automatically; submitted answers are locked and staff can reopen a section; when a fee is due is chosen per fee; a role that says nothing about Portals has no access; staff can preview as a student but not fill in or pay; gateway charges aren't added to the fee; uploads stay closed on live portals until the virus scanner is set up.

## What the owner asked for (29 Dec 2026)

- A portal where students apply, with portals built **inside the CRM**.
- An **advanced builder with different pages**, not one fixed page.
- **Payment integrations.** Fees were parked on 27 Dec 2026; they are now part of this plan.
- **Staging as well as production** for a portal.
- The portal runs on **the client's own domain**. "should not be our domain".
- **MCP must be able to build the full thing from designs:** the owner gives a design to an AI app and it builds the portal.
- Look at the portals of other CRMs.

Offer letters were parked on 27 Dec 2026 and haven't been mentioned since: still parked.

## How a portal is built

| Way | Used for |
|---|---|
| **Drag and drop** | The main way, no code: templates, pages, sections, blocks, styles |
| **AI app (MCP)** | Builds the same things from a design or a description; a person checks and publishes |
| **CSS** | Fine-tuning the look; limited to the portal |
| **HTML block** | Own content (a table, an embedded video). Cleaned; scripts are removed |
| **Clients' own Node.js or JavaScript** | Not offered. Run on our server or on a signed-in page, one mistake could expose students' data or stop the CRM. Google Analytics and Meta Pixel are ID boxes, for public pages only |

**One page format for everything.** A portal is stored as one structured description: theme, menus, pages, sections, blocks, settings. The builder, the templates and MCP all write that same format, and one renderer shows it. So whatever MCP builds can be opened and changed by hand, and the other way round. This has to be right in the first release, even though MCP comes later.

### The builder

- **Pages:** as many as needed, with address, title, menu place, search and sharing text; public, signed in only, or "landing" without menu. Copy a page, order them, 404 page.
- **Layout:** sections, rows, columns, grids and boxes that can be nested; different sizes, order and visibility for laptop, tablet and phone.
- **Look:** colours, fonts (also uploaded), text sizes, spacing, corners and shadows set once for the portal, changeable per block; hover states; simple entry animations; dark sections.
- **Content blocks:** text, picture, video, button, icon, list, table, tabs, accordion, slider, gallery, pop-up, countdown, testimonials, numbers, map, HTML.
- **CRM blocks:** programme list and search, programme page filled from the catalogue, enquiry form, start an application, eligibility check, fee table.
- **Signed-in blocks:** my applications, application form, documents, status and what is still needed, payments and receipts, messages, profile. Look and wording can change; their security can't.
- **Reusable parts:** header, footer and any section saved as "shared" change everywhere at once. Templates per workspace.
- **Working safely:** autosaved draft, undo and redo, history, a warning when two people edit, comments for reviewers, and a check before publishing (broken links, missing alt text, poor contrast, no privacy link).

### Building from a design with MCP

What the owner does: attach a picture or PDF of the design (or point the AI app at Figma through Figma's own connector) in Claude or ChatGPT and ask for the portal.

1. The AI reads the design itself and asks our server for the building kit: every block, its settings, the page format, the workspace's programmes, forms and checklists.
2. It writes the theme, then the pages one by one, each checked at once with a clear error when something doesn't fit.
3. It connects the real parts: programmes, application form, documents list, fees.
4. It gets back a private preview link and a list of problems (blocks that overflow on a phone, missing pictures, poor contrast) and corrects them.
5. It puts the result on **staging**. **Live needs a person's yes in the CRM.**

| Planned tools | Level |
|---|---|
| Read the building kit, portals, pages, versions, problems | read |
| Create a portal draft; set theme and menus; add, change, move, remove pages, sections and blocks (whole page or a small part); custom CSS; make or change the application form; picture upload link; preview link; publish to staging | everyday (a draft or staging only) |
| Publish to live, go back to an older live version | sensitive: a person confirms in the CRM |
| Payment keys, domains, deleting a portal, students' data through these tools | never |

**Fidelity, to say plainly to clients:** a design made of normal web layout can be matched closely. Effects outside the blocks (3D, unusual animation, own scripts) can't. The result still needs a person's look on a phone and a laptop.

**Pictures are the known obstacle (checked 29 Dec 2026).** The AI sees an attached design, but it can't simply pass the file on to our server. Claude's way to do that is experimental, needs our connector to be listed in Claude's directory and our file address approved by Anthropic, and is closed to some organisations. So:
- the tool gives a **one-time upload link**; the person drops the logo and photos there, and the AI then uses them by name;
- a picture that is already on the web is fetched by our server from its address, through the existing outbound guard;
- direct handing over later, if the connector gets listed.

Whether the Claude app shows the AI a screenshot sent back by our server isn't stated; it is announced only for the API, in beta. The design above doesn't depend on it.

## Staging and production

- **Draft → staging → live.** Staging and live are fixed, numbered versions. Publishing shows what changes; any earlier version can be put back.
- **Staging** has its own address, opens only for allowed people, is hidden from search engines, and shows a "Test" bar.
- **Test applications are stored apart from real ones,** so no report, automation or list can count them by mistake. They create no leads. Email and WhatsApp go only to named testers. Payments use the gateway's test mode.
- This is staging of a portal's content. New CRM code is tested before release as today. A second server for the whole CRM isn't part of this (it would be paid infrastructure).

## The client's domain

- Live such as `apply.client.com`, staging such as `apply-staging.client.com`; several portals per workspace, each with its own addresses. Two DNS records per address, certificate automatic.
- **Live can't be published before the domain is connected.** Until then there is a private preview for staff inside the CRM. Links, downloads and the return from a payment use the client's domain; emails use the client's verified sender.
- A subdomain, not the bare domain, which normally carries the client's website.
- That host serves the portal only, never the CRM's sign-in or its other addresses.
- **Today:** one subdomain per workspace, for the CRM itself ([branding-domains](modules/branding-domains.md)). It must grow to several hosts with a purpose. No real client domain is connected yet, so a trial with a real one comes first.

## Payments

- **The client's own gateway account.** Money goes straight to the client; it never passes through us.
- **Razorpay first,** then Cashfree, PayU, Stripe, Juspay (round-2 Q12), one adapter each. Connecting: keys typed in the CRM and stored sealed. Later "Connect with Razorpay" (their partner sign-in; needs a partner registration by the owner, and its pass must be renewed: the pages found say 90 and 180 days).
- **The gateway's own payment page,** so card details never reach us.
- **Never trust the browser:** the amount comes from the fee plan on the server; a fee is paid only after the gateway's signed message or our own check with the gateway; the same message twice counts once; a daily comparison finds missed ones.
- **Features:** application, registration, token and instalment fees; due dates; discounts and scholarships; vouchers; pay again after a failure; receipt as PDF; payment link by email or WhatsApp; offline payment recorded by staff; refunds started by staff with a second person's approval; collection report and export; automations for due, paid and failed.
- Fees can also hold a stage: "can't be submitted before the fee is paid".

## Student side and safety

- Sign-in with a code by email, or WhatsApp where the workspace has it. No SMS provider is connected. Email is the main identity.
- Students are never CRM users: own accounts, own sessions, own addresses in the API, only their own applications. Internal notes, scores and staff comments are never sent to the browser.
- A verified email or phone finds the lead, otherwise a new lead; owner and source stay. **Never show an application on a phone match alone:** parents and siblings share numbers.
- After submitting, answers are locked; staff can reopen a section.
- **Uploads come from strangers: the virus scanner must exist first** (shared with the [support inbox](SUPPORT_INBOX_PLAN.md), release 2).
- Under-18s and consent: at least a privacy notice and a consent tick; the larger privacy work is parked by the owner.
- Codes and forms are limited per address and per person; sign-in never says whether an email is known.
- Portals are a module of their own, off until Super Admin switches it on.

## How others do it (looked up 29 Dec 2026)

| | Building | Pages and sign-in | Test and live | Domain | Payments |
|---|---|---|---|---|---|
| **LeadSquared** | Drag and drop from templates or from scratch: sections, rows, columns, elements, HTML block, saved sections, separate phone layout; or upload own HTML with their API | Several pages, some only after sign-in; password or a code by email or phone; one form per page | "Publish to Test", then "Publish to Live"; versions listed, clone | Own subdomain through DNS records; needed for live | Payment field in a form with several gateways; signed webhook needed |
| **Meritto** | Form builder per programme | Register once, several programmes; documents with rejection reasons; exam slots, interviews, offers, queries | not stated | Own address, logo, colours | Application, token, instalment and seat fees; retry; receipts |
| **Slate** | Layout editor with rows, columns, widgets and merge fields | Application portal, status page, checklists | Portal kept inactive until live; staff view as the applicant | not stated | Payment rules |
| **Salesforce Education Cloud** | Site template with ready pages and components | Applications in stages, conditional questions, files, recommendation letters | not stated on the page read | not stated on the page read | not stated on the page read |
| **Webflow** (website builder, for MCP) | An AI app can make pages, elements, styles, components, variables | | Work in a separate branch, then merge | | |

**Take over:** templates and saved sections, a phone layout, test before live, domain needed for live (LeadSquared); reasons for refused documents, retry and receipts, one account for several programmes (Meritto); staff can view the portal as the student (Slate); AI work kept apart from live, an activity log (Webflow).
**Do better:** several forms on a page, staging with its own domain and separate test applications, going back to an older version in one step, building from a design through MCP without a browser window open (Webflow needs its designer open for picture uploads and snapshots).

"Not stated" means that the pages read don't say it, not that the product lacks it. Nothing here was tried in a real account.

Sources: LeadSquared [Portal Designer](https://help.leadsquared.com/?p=15007), [Portal Management](https://help.leadsquared.com/?p=13723), [custom domains](https://help.leadsquared.com/use-custom-domains-for-your-portals/), [sign-up forms](https://help.leadsquared.com/?p=15426), [payment gateways in forms](https://help.leadsquared.com/how-to-add-a-payment-gateway-to-a-form/); Meritto [student admission portal](https://www.meritto.com/application-automation/student-admission-portal), [application automation](https://www.meritto.com/application-automation/); Slate [application management portal](https://knowledge.technolutions.net/docs/application-management-portal), [application checklist](https://knowledge.technolutions.net/docs/application-building-checklist); Salesforce [applicant portal](https://trailhead.salesforce.com/content/learn/modules/recruitment-and-admissions-with-education-cloud/discover-the-applicant-portal-and-dynamic-applications); Webflow [MCP overview](https://developers.webflow.com/mcp/reference/overview.md); Claude [files in connectors](https://claude.com/docs/connectors/building/files.md), [images from tools](https://claude.com/changelog/mcp-tool-images-on-the-messages-api); Razorpay [partner sign-in](https://razorpay.com/docs/partners/technology-partners/onboard-businesses/integrate-oauth/integration-steps).

## Proposed order (of 29 Dec 2026; replaced by the decision to build it all)

| Release | Contents | Size |
|---|---|---|
| 0 | Virus scanner for uploads (AWS GuardDuty, built with the support inbox); trial of a real client domain | M |
| 1 | Page format and renderer, student sign-in, application form with save and continue, documents, status, staging and live, client domains, one good template with simple editing | XL |
| 2 | The advanced builder: pages, nested layout, phone layout, all blocks, shared parts, templates | XL |
| 3 | Payments with Razorpay, receipts, collection report; then the other gateways one by one | L |
| 4 | MCP building from designs, on the format of release 1 and the blocks of release 2 | L |
| 5 | Reminders, questions as cases, parent access, drop-off report | M |
| Parked | Offer letters and enrolment | L |

It is the largest piece of work in the backlog. Migrations are needed in releases 1, 2 and 3, each with its own approval. Already there: universities, programmes, courses, intakes, stages, checklists, document review, eligibility, application automations, the form engine with drafts and versions, workspace branding, WhatsApp login codes; the tables `FeePlan`, `ScholarshipRule`, `ApplicationPaymentMilestone` and `ApplicationOffer` exist but nothing uses them.

## Still needed from the owner

A real client domain for the trial, gateway test accounts, SMS accounts with DLT registration, the AWS steps for the virus scanner, and whether the portal is charged separately to clients.

## The 14 questions kept while building, answered by the owner (30 Dec 2026)

| # | Question | Answer |
|---|---|---|
| 1 | "Do not SMS" and sign-in codes by SMS | The code is still sent (changed after the build) |
| 2 | Monthly message limit reached | Codes still go out and are counted (changed) |
| 3 | "Do not email" and sign-in codes by email | The code is still sent (changed) |
| 1–3 | WhatsApp codes and "Do not WhatsApp" | Same rule for all channels (changed). A blocked number and an address on the suppression list, for example after a bounce, still get nothing |
| 4 | First gateway to try with a real test account | Razorpay |
| 5 | A lone admin can't approve their own refund | The note on the settings page is enough |
| 6 | Accountant check before GST invoices are used | No check needed: clients may turn them on after the release and are responsible for them |
| 7 | A switch to stop AI apps from fetching pictures by web address | No switch |
| 8 | Consent and stage texts of a live portal | People only, never an AI app |
| 9 | Empty case and application record after a privacy delete | They stay |
| 10 | Payer's name and address on receipts after a privacy delete | They stay |
| 11 | News and reminders for people with a phone number only | By SMS or WhatsApp, in a later release |
| 12 | Language of codes and emails | English for every portal |
| 13 | A refund the bank sends back | No extra paper |
| 14 | Closing a submission stops its fees until it is opened again | Right |

**Production database:** the owner approved migrations 0220, 0221 and 0222 for the next deploy (30 Dec 2026). The deploy itself is still theirs to start.
