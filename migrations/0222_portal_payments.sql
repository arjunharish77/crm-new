-- Portal payments: fees, discounts, what a submission owes, payments through the client's own gateway account,
-- refunds, receipts and the money ledger (docs/crm/PORTALS_PLAN.md, "Payments"; owner, 30 Dec 2026).
--
-- New tables only. No existing table is changed. An older image ignores all of it.
--
-- Money hangs on "PortalSubmission": nothing here belongs to one industry. Amounts are whole numbers in the
-- smallest unit of their currency (paise). Card details never reach the CRM.
--
-- Test and real money never mix: "isTest" is part of the links between charge, payment, refund, receipt and
-- gateway connection, so the database refuses a real payment on a test connection and the other way round.
--
-- Money records are never removed with a submission (the links have no cascade); only removing a whole workspace
-- takes them along. The ledger and the receipts can't be changed at all (triggers below).
--
-- Row security: every new table has the `tenant_scope` policy, enabled but not forced (as 0219).
--
-- Idempotent. One transaction (the runner's).
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- ---- The client's own gateway accounts ---------------------------------------------------------------------
create table if not exists public."PortalPaymentConnection" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  -- Empty: every portal of the workspace.
  "portalId" text,
  "provider" text not null check ("provider" in ('RAZORPAY', 'CASHFREE', 'PAYU', 'STRIPE', 'JUSPAY')),
  "name" text not null check (length("name") between 1 and 120),
  -- TEST: the gateway's practice mode, for staging. LIVE: real money, for live. Never changed afterwards.
  "mode" text not null check ("mode" in ('TEST', 'LIVE')),
  "isTest" boolean generated always as ("mode" = 'TEST') stored,
  -- Sealed (src/lib/server/secret-locations.ts, portal_payment.keys). Never returned to a browser.
  "secrets" jsonb not null default '{}'::jsonb check (jsonb_typeof("secrets") = 'object'),
  -- The part of the address the gateway sends its messages to. Not a key: the gateway's signature is the proof.
  "webhookToken" text not null unique check ("webhookToken" ~ '^[A-Za-z0-9_-]{32,64}$'),
  "status" text not null default 'ACTIVE' check ("status" in ('ACTIVE', 'OFF')),
  -- The one new payments go to. Others stay able to receive messages and give refunds.
  "isMain" boolean not null default false,
  "checkedAt" timestamptz,
  "checkOk" boolean,
  "checkNote" text,
  "lastMessageAt" timestamptz,
  "comparedAt" timestamptz,
  "comparison" jsonb not null default '{}'::jsonb check (jsonb_typeof("comparison") = 'object'),
  "createdBy" text,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  check ("status" = 'ACTIVE' or not "isMain"),
  unique ("tenantId", id),
  unique ("tenantId", id, "isTest"),
  foreign key ("tenantId", "portalId") references public."Portal"("tenantId", id)
);
create unique index if not exists "PortalPaymentConnection_main" on public."PortalPaymentConnection" ("tenantId", (coalesce("portalId", '')), "mode") where "isMain";
create index if not exists "PortalPaymentConnection_tenant" on public."PortalPaymentConnection" ("tenantId", "createdAt");
create index if not exists "PortalPaymentConnection_compare" on public."PortalPaymentConnection" ("comparedAt" nulls first) where "status" = 'ACTIVE';

-- One row per workspace: who may give money back, and who issues its receipts.
create table if not exists public."PortalPaymentSettings" (
  "tenantId" text primary key references public."Tenant"(id) on delete cascade,
  -- SECOND: a second person always approves. ADMINS: an admin alone. LIMIT: alone up to the limit, a second person above.
  "refundRule" text not null default 'SECOND' check ("refundRule" in ('SECOND', 'ADMINS', 'LIMIT')),
  "refundLimitMinor" bigint not null default 0 check ("refundLimitMinor" >= 0),
  "legalName" text,
  "gstin" text check ("gstin" ~ '^[0-9]{2}[A-Z0-9]{13}$'),
  -- The two-digit GST state code.
  "stateCode" text check ("stateCode" ~ '^[0-9]{2}$'),
  "address" jsonb not null default '{}'::jsonb check (jsonb_typeof("address") = 'object'),
  "receiptPrefix" text not null default 'RCT' check ("receiptPrefix" ~ '^[A-Z0-9]{1,3}$'),
  "invoicePrefix" text not null default 'INV' check ("invoicePrefix" ~ '^[A-Z0-9]{1,3}$'),
  "creditPrefix" text not null default 'CRN' check ("creditPrefix" ~ '^[A-Z0-9]{1,3}$'),
  "refundPrefix" text not null default 'RFN' check ("refundPrefix" ~ '^[A-Z0-9]{1,3}$'),
  "receiptNote" text,
  "updatedBy" text,
  "updatedAt" timestamptz not null default now(),
  -- Two series can't share a prefix, or two documents could carry one number.
  constraint "PortalPaymentSettings_prefixes" check ("receiptPrefix" <> "invoicePrefix" and "receiptPrefix" <> "creditPrefix" and "receiptPrefix" <> "refundPrefix"
    and "invoicePrefix" <> "creditPrefix" and "invoicePrefix" <> "refundPrefix" and "creditPrefix" <> "refundPrefix")
);

-- ---- What can be asked for ---------------------------------------------------------------------------------
create table if not exists public."PortalFee" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "portalId" text,
  "kind" text not null default 'APPLICATION' check ("kind" in ('APPLICATION', 'REGISTRATION', 'TOKEN', 'INSTALMENT', 'OTHER')),
  "name" text not null check (length("name") between 1 and 120),
  "description" text,
  "amountMinor" bigint not null check ("amountMinor" between 1 and 100000000000),
  "currency" text not null default 'INR' check ("currency" ~ '^[A-Z]{3}$'),
  -- Before it is sent in, after it, or when a stage is reached.
  "dueWhen" text not null default 'BEFORE_SUBMIT' check ("dueWhen" in ('BEFORE_SUBMIT', 'AFTER_SUBMIT', 'AT_STAGE')),
  "dueStageId" text,
  "dueDays" integer not null default 0 check ("dueDays" between 0 and 730),
  -- It can't be sent in before this is paid.
  "neededToSubmit" boolean not null default true,
  -- It can't move to this stage before this is paid.
  "holdStageId" text,
  -- [{ "name", "amountMinor", "dueDays" }]; they add up to the amount. Empty: paid in one go.
  "instalments" jsonb not null default '[]'::jsonb check (jsonb_typeof("instalments") = 'array'),
  -- { "programId": ["…"] }: only for submissions about one of these. Empty: for all.
  "subjects" jsonb not null default '{}'::jsonb check (jsonb_typeof("subjects") = 'object'),
  "gstOn" boolean not null default false,
  "gstRateBp" integer not null default 0 check ("gstRateBp" between 0 and 10000),
  "sac" text check ("sac" ~ '^[0-9]{4,8}$'),
  "priceIncludesTax" boolean not null default false,
  "position" integer not null default 0,
  "isActive" boolean not null default true,
  "createdBy" text,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  check ("dueWhen" <> 'AT_STAGE' or "dueStageId" is not null),
  check ("dueWhen" = 'BEFORE_SUBMIT' or not "neededToSubmit"),
  unique ("tenantId", id),
  foreign key ("tenantId", "portalId") references public."Portal"("tenantId", id)
);
create index if not exists "PortalFee_tenant" on public."PortalFee" ("tenantId", "portalId", "position");

-- Discounts and scholarships (given by staff or by themselves) and vouchers (a code the person types).
create table if not exists public."PortalDiscount" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "portalId" text,
  "kind" text not null check ("kind" in ('DISCOUNT', 'SCHOLARSHIP', 'VOUCHER')),
  "name" text not null check (length("name") between 1 and 120),
  "code" text check ("code" ~ '^[A-Z0-9-]{3,40}$'),
  -- Given by itself when the fee is made. Never for a voucher.
  "isAutomatic" boolean not null default false,
  "percentBp" integer check ("percentBp" between 1 and 10000),
  "amountMinor" bigint check ("amountMinor" > 0),
  "currency" text not null default 'INR' check ("currency" ~ '^[A-Z]{3}$'),
  -- The most a percentage takes off.
  "maxAmountMinor" bigint check ("maxAmountMinor" > 0),
  "validFrom" date,
  "validTo" date,
  "maxUses" integer check ("maxUses" > 0),
  "maxUsesPerPerson" integer check ("maxUsesPerPerson" > 0),
  -- Empty: every fee.
  "feeIds" text[] not null default '{}',
  "subjects" jsonb not null default '{}'::jsonb check (jsonb_typeof("subjects") = 'object'),
  "isActive" boolean not null default true,
  "createdBy" text,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  check (("percentBp" is null) <> ("amountMinor" is null)),
  check (("kind" = 'VOUCHER') = ("code" is not null)),
  check ("kind" <> 'VOUCHER' or not "isAutomatic"),
  check ("validTo" is null or "validFrom" is null or "validTo" >= "validFrom"),
  unique ("tenantId", id),
  foreign key ("tenantId", "portalId") references public."Portal"("tenantId", id)
);
create unique index if not exists "PortalDiscount_code" on public."PortalDiscount" ("tenantId", "code") where "code" is not null;
create index if not exists "PortalDiscount_tenant" on public."PortalDiscount" ("tenantId", "portalId", "createdAt" desc);

-- ---- What one submission owes. Name, amounts and tax are frozen: a later change of the fee doesn't touch it -------
create table if not exists public."PortalCharge" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "portalId" text not null,
  "submissionId" text not null,
  "accountId" text not null,
  "isTest" boolean not null,
  "feeId" text not null,
  -- 0: the whole fee. 1, 2, 3 …: that instalment.
  "part" integer not null default 0 check ("part" >= 0),
  "kind" text not null,
  "name" text not null,
  "description" text,
  "currency" text not null check ("currency" ~ '^[A-Z]{3}$'),
  "amountMinor" bigint not null check ("amountMinor" >= 0),
  "discountMinor" bigint not null default 0 check ("discountMinor" >= 0 and "discountMinor" <= "amountMinor"),
  "gstOn" boolean not null default false,
  "gstRateBp" integer not null default 0,
  "sac" text,
  "priceIncludesTax" boolean not null default false,
  -- The tax inside "payableMinor".
  "taxMinor" bigint not null default 0 check ("taxMinor" >= 0),
  "payableMinor" bigint not null check ("payableMinor" >= 0),
  "paidMinor" bigint not null default 0 check ("paidMinor" >= 0 and "paidMinor" <= "payableMinor"),
  "refundedMinor" bigint not null default 0 check ("refundedMinor" >= 0 and "refundedMinor" <= "paidMinor"),
  "waivedMinor" bigint not null default 0 check ("waivedMinor" >= 0 and "waivedMinor" <= "payableMinor"),
  "status" text not null default 'DUE' check ("status" in ('DUE', 'PARTLY_PAID', 'PAID', 'WAIVED', 'CANCELLED', 'REFUNDED')),
  "neededToSubmit" boolean not null default false,
  "holdStageId" text,
  "dueOn" date,
  "note" text,
  "paidAt" timestamptz,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  unique ("tenantId", id),
  unique ("tenantId", id, "isTest"),
  unique ("submissionId", "feeId", "part"),
  foreign key ("tenantId", "portalId") references public."Portal"("tenantId", id),
  foreign key ("tenantId", "submissionId") references public."PortalSubmission"("tenantId", id),
  foreign key ("tenantId", "accountId") references public."PortalAccount"("tenantId", id),
  foreign key ("tenantId", "feeId") references public."PortalFee"("tenantId", id)
);
create index if not exists "PortalCharge_submission" on public."PortalCharge" ("tenantId", "submissionId", "createdAt");
create index if not exists "PortalCharge_portal" on public."PortalCharge" ("tenantId", "portalId", "isTest", "status", "dueOn");
create index if not exists "PortalCharge_account" on public."PortalCharge" ("tenantId", "accountId");
create index if not exists "PortalCharge_fee" on public."PortalCharge" ("tenantId", "feeId");
create index if not exists "PortalCharge_late" on public."PortalCharge" ("dueOn") where "status" in ('DUE', 'PARTLY_PAID');

create table if not exists public."PortalDiscountUse" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "discountId" text not null,
  "chargeId" text not null,
  "submissionId" text not null,
  "feeId" text not null,
  "accountId" text not null,
  "isTest" boolean not null,
  "amountMinor" bigint not null check ("amountMinor" >= 0),
  "givenBy" text,
  "givenByName" text,
  "createdAt" timestamptz not null default now(),
  "removedAt" timestamptz,
  "removedBy" text,
  foreign key ("tenantId", "discountId") references public."PortalDiscount"("tenantId", id),
  foreign key ("tenantId", "chargeId", "isTest") references public."PortalCharge"("tenantId", id, "isTest")
);
create unique index if not exists "PortalDiscountUse_once" on public."PortalDiscountUse" ("chargeId", "discountId") where "removedAt" is null;
create index if not exists "PortalDiscountUse_discount" on public."PortalDiscountUse" ("tenantId", "discountId", "isTest") where "removedAt" is null;

-- ---- Payments: one row per try ------------------------------------------------------------------------------
create table if not exists public."PortalPayment" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "portalId" text not null,
  "submissionId" text not null,
  "chargeId" text not null,
  "accountId" text not null,
  "isTest" boolean not null,
  -- Empty for a payment staff recorded.
  "connectionId" text,
  "provider" text not null check ("provider" in ('RAZORPAY', 'CASHFREE', 'PAYU', 'STRIPE', 'JUSPAY', 'OFFLINE')),
  -- Our own number for it at the gateway: letters and digits, at most 20.
  "reference" text not null unique check ("reference" ~ '^[A-Z0-9]{8,20}$'),
  "amountMinor" bigint not null check ("amountMinor" > 0),
  "currency" text not null check ("currency" ~ '^[A-Z]{3}$'),
  -- CREATED: being set up. OPEN: the person can pay. CHECKING: the bank hasn't decided. REVIEW: money arrived that
  -- doesn't fit (paid twice, another amount, a fee that isn't due any more); a person decides.
  "status" text not null default 'CREATED' check ("status" in ('CREATED', 'OPEN', 'CHECKING', 'PAID', 'FAILED', 'EXPIRED', 'CANCELLED', 'REVIEW')),
  "problem" text check ("problem" in ('AMOUNT', 'CURRENCY', 'TWICE', 'NOT_DUE', 'REFUND_ELSEWHERE', 'REFUND_FAILED')),
  "receivedMinor" bigint check ("receivedMinor" >= 0),
  "receivedCurrency" text,
  "refundedMinor" bigint not null default 0 check ("refundedMinor" >= 0),
  "method" text,
  "gatewayOrderId" text,
  "gatewayPaymentId" text,
  "payUrl" text,
  -- The portal's own address the person comes back to.
  "returnOrigin" text,
  -- Who the receipt is for, as given when paying: name, state code, GSTIN, address.
  "payer" jsonb not null default '{}'::jsonb check (jsonb_typeof("payer") = 'object'),
  "failure" text,
  "offlineReference" text,
  "note" text,
  "recordedBy" text,
  "recordedByName" text,
  "requestKey" text,
  "expiresAt" timestamptz,
  "checkedAt" timestamptz,
  "paidAt" timestamptz,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  check (("provider" = 'OFFLINE') = ("connectionId" is null)),
  check ("status" not in ('PAID', 'REVIEW') or "receivedMinor" is not null),
  check ("refundedMinor" <= coalesce("receivedMinor", 0)),
  unique ("tenantId", id),
  unique ("tenantId", id, "isTest"),
  foreign key ("tenantId", "submissionId") references public."PortalSubmission"("tenantId", id),
  foreign key ("tenantId", "chargeId", "isTest") references public."PortalCharge"("tenantId", id, "isTest"),
  foreign key ("tenantId", "connectionId", "isTest") references public."PortalPaymentConnection"("tenantId", id, "isTest")
);
-- Two people clicking at once share one try.
create unique index if not exists "PortalPayment_one_open" on public."PortalPayment" ("chargeId") where "status" in ('CREATED', 'OPEN');
create unique index if not exists "PortalPayment_request" on public."PortalPayment" ("chargeId", "requestKey") where "requestKey" is not null;
create index if not exists "PortalPayment_charge" on public."PortalPayment" ("tenantId", "chargeId", "createdAt" desc);
create index if not exists "PortalPayment_portal" on public."PortalPayment" ("tenantId", "portalId", "isTest", "createdAt" desc);
create index if not exists "PortalPayment_connection" on public."PortalPayment" ("tenantId", "connectionId", "createdAt" desc) where "connectionId" is not null;
create index if not exists "PortalPayment_open" on public."PortalPayment" ("checkedAt" nulls first) where "status" in ('CREATED', 'OPEN', 'CHECKING');
create index if not exists "PortalPayment_review" on public."PortalPayment" ("tenantId", "portalId") where "problem" is not null;

-- A link anybody can pay one fee with (a parent, for example). Only its hash is kept.
create table if not exists public."PortalPaymentLink" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "chargeId" text not null,
  "tokenHash" text not null unique,
  "expiresAt" timestamptz not null,
  "revokedAt" timestamptz,
  "createdBy" text,
  "createdAt" timestamptz not null default now(),
  foreign key ("tenantId", "chargeId") references public."PortalCharge"("tenantId", id)
);
create index if not exists "PortalPaymentLink_charge" on public."PortalPaymentLink" ("tenantId", "chargeId");

-- ---- Refunds ------------------------------------------------------------------------------------------------
create table if not exists public."PortalRefund" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "portalId" text not null,
  "chargeId" text not null,
  "paymentId" text not null,
  "isTest" boolean not null,
  "reference" text not null unique check ("reference" ~ '^[A-Z0-9]{8,20}$'),
  "amountMinor" bigint not null check ("amountMinor" > 0),
  "currency" text not null,
  "reason" text not null check (length("reason") between 1 and 1000),
  -- GATEWAY: back the way it came. OFFLINE: given back by the workspace itself, only recorded here.
  "method" text not null check ("method" in ('GATEWAY', 'OFFLINE')),
  "offlineReference" text,
  -- WAITING: for a second person. SENDING: on its way to the gateway. PROCESSING: the gateway has it.
  "status" text not null check ("status" in ('WAITING', 'DECLINED', 'SENDING', 'PROCESSING', 'DONE', 'FAILED')),
  "needsSecond" boolean not null,
  "askedBy" text not null,
  "askedByName" text,
  "askedAt" timestamptz not null default now(),
  "decidedBy" text,
  "decidedByName" text,
  "decidedAt" timestamptz,
  "decisionNote" text,
  "gatewayRefundId" text,
  "sentAt" timestamptz,
  "attempts" integer not null default 0,
  "checkedAt" timestamptz,
  "doneAt" timestamptz,
  "failure" text,
  "requestKey" text,
  "updatedAt" timestamptz not null default now(),
  -- Never the person who asked, whatever the screen or the code says.
  constraint "PortalRefund_second_person" check (not "needsSecond" or "decidedBy" is null or "decidedBy" <> "askedBy"),
  constraint "PortalRefund_decided" check (not "needsSecond" or "status" = 'WAITING' or "decidedBy" is not null),
  unique ("tenantId", id),
  foreign key ("tenantId", "chargeId", "isTest") references public."PortalCharge"("tenantId", id, "isTest"),
  foreign key ("tenantId", "paymentId", "isTest") references public."PortalPayment"("tenantId", id, "isTest")
);
create unique index if not exists "PortalRefund_request" on public."PortalRefund" ("paymentId", "requestKey") where "requestKey" is not null;
create index if not exists "PortalRefund_payment" on public."PortalRefund" ("tenantId", "paymentId", "askedAt" desc);
create index if not exists "PortalRefund_portal" on public."PortalRefund" ("tenantId", "portalId", "isTest", "status", "askedAt" desc);
create index if not exists "PortalRefund_open" on public."PortalRefund" ("checkedAt" nulls first) where "status" in ('SENDING', 'PROCESSING');

-- ---- The ledger: every movement, never changed ------------------------------------------------------------
create table if not exists public."PortalPaymentLedger" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "portalId" text not null,
  "submissionId" text not null,
  "chargeId" text not null,
  "paymentId" text,
  "refundId" text,
  "isTest" boolean not null,
  -- PAYMENT, REFUND and REFUND_BACK are money; the others say what is owed. REFUND has a minus amount; REFUND_BACK is
  -- one the bank returned after it was done, with a plus.
  "kind" text not null check ("kind" in ('CHARGE', 'DISCOUNT', 'WAIVED', 'CANCELLED', 'RESTORED', 'PAYMENT', 'COUNTED', 'REFUND', 'REFUND_BACK')),
  "amountMinor" bigint not null,
  "currency" text not null,
  "provider" text,
  "method" text,
  "connectionId" text,
  "actorId" text,
  "actorName" text,
  "details" jsonb not null default '{}'::jsonb check (jsonb_typeof("details") = 'object'),
  -- The day money moved, in the workspace's own time zone.
  "day" date not null,
  "createdAt" timestamptz not null default now(),
  foreign key ("tenantId", "chargeId", "isTest") references public."PortalCharge"("tenantId", id, "isTest"),
  foreign key ("tenantId", "paymentId", "isTest") references public."PortalPayment"("tenantId", id, "isTest")
);
-- One payment and one refund are written once, whatever happens twice.
create unique index if not exists "PortalPaymentLedger_payment_once" on public."PortalPaymentLedger" ("paymentId") where "kind" = 'PAYMENT';
create unique index if not exists "PortalPaymentLedger_refund_once" on public."PortalPaymentLedger" ("refundId") where "kind" = 'REFUND';
create unique index if not exists "PortalPaymentLedger_refund_back_once" on public."PortalPaymentLedger" ("refundId") where "kind" = 'REFUND_BACK';
create index if not exists "PortalPaymentLedger_charge" on public."PortalPaymentLedger" ("tenantId", "chargeId", "createdAt");
create index if not exists "PortalPaymentLedger_report" on public."PortalPaymentLedger" ("tenantId", "isTest", "day", "portalId") where "kind" in ('PAYMENT', 'REFUND', 'REFUND_BACK');

-- ---- Receipts, tax invoices, credit notes: frozen as issued, with yearly numbers without gaps --------------
create table if not exists public."PortalNumberSeries" (
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "kind" text not null check ("kind" in ('RECEIPT', 'TAX_INVOICE', 'CREDIT_NOTE', 'REFUND_NOTE')),
  -- The financial year, "26-27".
  "year" text not null check ("year" ~ '^[0-9]{2}-[0-9]{2}$'),
  "isTest" boolean not null,
  "last" integer not null default 0 check ("last" >= 0),
  primary key ("tenantId", "kind", "year", "isTest")
);
create table if not exists public."PortalReceipt" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "portalId" text not null,
  "submissionId" text not null,
  "accountId" text not null,
  "chargeId" text not null,
  "paymentId" text not null,
  "refundId" text,
  "againstId" text references public."PortalReceipt"(id),
  "isTest" boolean not null,
  "kind" text not null check ("kind" in ('RECEIPT', 'TAX_INVOICE', 'CREDIT_NOTE', 'REFUND_NOTE')),
  "number" text not null,
  "currency" text not null,
  "amountMinor" bigint not null check ("amountMinor" > 0),
  "taxableMinor" bigint not null default 0,
  "cgstMinor" bigint not null default 0,
  "sgstMinor" bigint not null default 0,
  "igstMinor" bigint not null default 0,
  -- Everything the PDF is drawn from, as it was that day.
  "snapshot" jsonb not null check (jsonb_typeof("snapshot") = 'object'),
  "issuedOn" date not null,
  "createdAt" timestamptz not null default now(),
  unique ("tenantId", "isTest", "number"),
  foreign key ("tenantId", "chargeId", "isTest") references public."PortalCharge"("tenantId", id, "isTest"),
  foreign key ("tenantId", "paymentId", "isTest") references public."PortalPayment"("tenantId", id, "isTest")
);
create unique index if not exists "PortalReceipt_once" on public."PortalReceipt" ("paymentId", "kind", (coalesce("refundId", '')));
create index if not exists "PortalReceipt_charge" on public."PortalReceipt" ("tenantId", "chargeId", "createdAt");

create or replace function public.portal_money_is_fixed() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  -- Allowed only when it goes along with the whole workspace (fired from the foreign key's trigger).
  if tg_op = 'DELETE' and pg_catalog.pg_trigger_depth() > 1 then
    return old;
  end if;
  raise exception 'PORTAL_MONEY_IS_FIXED: the payment ledger and receipts cannot be changed or removed (%)', tg_op using errcode = '42501';
end $$;
revoke all on function public.portal_money_is_fixed() from public;
do $$
declare t text;
begin
  foreach t in array array['PortalPaymentLedger', 'PortalReceipt'] loop
    execute format('drop trigger if exists portal_money_no_change on public.%I', t);
    execute format('create trigger portal_money_no_change before update or delete on public.%I for each row execute function public.portal_money_is_fixed()', t);
    execute format('drop trigger if exists portal_money_no_truncate on public.%I', t);
    execute format('create trigger portal_money_no_truncate before truncate on public.%I for each statement execute function public.portal_money_is_fixed()', t);
    execute format('alter table public.%I enable always trigger portal_money_no_change', t);
    execute format('alter table public.%I enable always trigger portal_money_no_truncate', t);
  end loop;
end $$;

-- ---- Messages from gateways: each counts once. What it said is kept without names, numbers or card data ----------
create table if not exists public."PortalGatewayMessage" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "connectionId" text not null,
  "dedupeKey" text not null,
  "type" text not null,
  "paymentId" text,
  "result" text not null,
  "facts" jsonb not null default '{}'::jsonb check (jsonb_typeof("facts") = 'object'),
  "createdAt" timestamptz not null default now(),
  unique ("connectionId", "dedupeKey"),
  foreign key ("tenantId", "connectionId") references public."PortalPaymentConnection"("tenantId", id)
);
create index if not exists "PortalGatewayMessage_payment" on public."PortalGatewayMessage" ("tenantId", "paymentId", "createdAt") where "paymentId" is not null;
create index if not exists "PortalGatewayMessage_list" on public."PortalGatewayMessage" ("tenantId", "connectionId", "createdAt" desc);

-- What the rest of the module still has to be told (message, timeline, automation). Written with the change itself,
-- so nothing is lost when the server stops in between.
create table if not exists public."PortalPaymentChange" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "key" text not null,
  "change" jsonb not null check (jsonb_typeof("change") = 'object'),
  "attempts" integer not null default 0,
  "nextTryAt" timestamptz not null default now(),
  "deliveredAt" timestamptz,
  "createdAt" timestamptz not null default now(),
  unique ("tenantId", "key")
);
create index if not exists "PortalPaymentChange_open" on public."PortalPaymentChange" ("nextTryAt") where "deliveredAt" is null;

-- ---- Row security and rights -------------------------------------------------------------------------------
do $$
declare
  t text;
begin
  foreach t in array array['PortalPaymentConnection', 'PortalPaymentSettings', 'PortalFee', 'PortalDiscount', 'PortalDiscountUse', 'PortalCharge',
    'PortalPayment', 'PortalPaymentLink', 'PortalRefund', 'PortalPaymentLedger', 'PortalNumberSeries', 'PortalReceipt', 'PortalGatewayMessage', 'PortalPaymentChange']
  loop
    execute format('alter table public.%I enable row level security', t);
    if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = t and policyname = 'tenant_scope') then
      execute format('create policy tenant_scope on public.%I using ("tenantId" = nullif(current_setting(''app.tenant_id'', true), '''')) with check ("tenantId" = nullif(current_setting(''app.tenant_id'', true), ''''))', t);
    end if;
    execute format('revoke all on public.%I from public', t);
    if exists (select 1 from pg_roles where rolname = 'crm_app') then
      execute format('grant select, insert, update, delete on public.%I to crm_app', t);
    end if;
    if exists (select 1 from pg_roles where rolname = 'comm_service') then
      execute format('revoke all on public.%I from comm_service', t);
    end if;
  end loop;
  -- The app only adds to these (scripts/db-migrate-local.js APPEND_ONLY_TABLES keeps it so).
  if exists (select 1 from pg_roles where rolname = 'crm_app') then
    if not exists (select 1 from pg_class c join pg_roles r on r.oid = c.relowner where c.oid = 'public."PortalPaymentLedger"'::regclass and r.rolname = 'crm_app') then
      revoke update, delete, truncate on public."PortalPaymentLedger", public."PortalReceipt" from crm_app;
    end if;
  end if;
end $$;
