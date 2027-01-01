import { assertTenantModule } from "@/lib/server/module-entitlements";
import { csvQuotedCell as escapeCsv } from "@/lib/csv-safe";
import { randomUUID } from "crypto";
import { createAuditLog } from "@/lib/server/crm";
import { getPartnerPayoutSettingsForTenant, listPayoutEntries } from "@/lib/server/payouts";
import { getPayoutVisiblePartnerUserIds } from "@/lib/server/partner-access";
import { assertFeatureEnabled } from "@/lib/server/entitlements";
import { query, queryOne, queryOneAsSystem, jsonbParam, type Queryable } from "@/lib/db/query";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { withTransaction } from "@/lib/db/transaction";
import { readPrivateFile, writePrivateFile } from "@/lib/storage/file-storage";
import { getFileObjectForEntity, upsertFileObjectForTenant } from "@/lib/repositories/files-postgres";
import { generateSignedDownloadToken, verifySignedDownloadToken } from "@/lib/server/signed-urls";
import { safeContentDispositionFilename, userMessage } from "@/lib/server/http";
import { errorDetail, logEvent } from "@/lib/server/logger";
import { UserError } from "@/lib/user-error";

type TenantUser = {
  id: string;
  tenantId: string | null;
  isTenantAdmin?: boolean;
  isPlatformAdmin?: boolean;
  isPartner?: boolean;
  role?: { permissions?: any } | string | null;
};

const INVOICE_COLUMNS = `id, "tenantId", "partnerId", "payoutId", "invoiceNumber", "invoiceDate", "supplierSnapshot",
            "recipientSnapshot", "lineItems", "taxableValue", "cgstAmount", "sgstAmount", "igstAmount",
            "totalAmount", "isGstInvoice", "pdfStoragePath", "status", "supersedesInvoiceId", "cancelledAt",
            "cancelledBy", "cancellationReason", "generatedAt", "generatedBy", "createdAt"`;

// --- Pure functions (no I/O) — kept separate and exported for direct unit testing. ---

// Supports {prefix}, {fy}, {counter}, and {counter:0Nd} for zero-padding to N digits.
export function formatInvoiceNumber(
  pattern: string,
  values: { prefix: string; counter: number; fy: string }
): string {
  return pattern.replace(/\{(prefix|fy|counter)(?::0(\d+)d)?\}/g, (_match, key: string, padWidth?: string) => {
    if (key === "prefix") return values.prefix;
    if (key === "fy") return values.fy;
    const counterStr = String(values.counter);
    return padWidth ? counterStr.padStart(Number(padWidth), "0") : counterStr;
  });
}

// Indian financial year: April 1 - March 31. E.g. 2026-03-31 -> "2025-26",
// 2026-04-01 -> "2026-27".
export function getCurrentFinancialYear(date: Date): string {
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth(); // 0-indexed; April = 3
  const fyStartYear = month >= 3 ? year : year - 1;
  const fyEndYearShort = String((fyStartYear + 1) % 100).padStart(2, "0");
  return `${fyStartYear}-${fyEndYearShort}`;
}

export type TaxSplit = { cgstAmount: number; sgstAmount: number; igstAmount: number; totalAmount: number };

// Place-of-supply logic: same state -> CGST+SGST split evenly; different state ->
// IGST at the full rate; unregistered supplier -> no GST at all (plain receipt).
export function computeTaxSplit(
  taxableValue: number,
  gstRatePercent: number,
  supplierState: string | null,
  recipientState: string | null,
  isGstInvoice: boolean
): TaxSplit {
  // The 15 digits a number holds exactly: 1.005 times 100 is 100.49999999999999 otherwise, and would round down.
  const round2 = (n: number) => Math.round(Number((n * 100).toPrecision(15))) / 100;

  if (!isGstInvoice) {
    return { cgstAmount: 0, sgstAmount: 0, igstAmount: 0, totalAmount: round2(taxableValue) };
  }

  const sameState =
    !!supplierState && !!recipientState && supplierState.trim().toLowerCase() === recipientState.trim().toLowerCase();

  if (sameState) {
    const half = round2((taxableValue * gstRatePercent) / 2 / 100);
    return { cgstAmount: half, sgstAmount: half, igstAmount: 0, totalAmount: round2(taxableValue + half * 2) };
  }

  const igst = round2((taxableValue * gstRatePercent) / 100);
  return { cgstAmount: 0, sgstAmount: 0, igstAmount: igst, totalAmount: round2(taxableValue + igst) };
}

// --- I/O functions ---

export async function getPartnerInvoiceTemplate(user: TenantUser, partnerId: string) {
  await assertFeatureEnabled(user.tenantId, "payoutsEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  if (!user.tenantId) return null;
  await assertTenantModule(user, "PARTNERS");
  return readInvoiceTemplate(user.tenantId, partnerId);
}

const readInvoiceTemplate = (tenantId: string, partnerId: string) => queryOne<any>(
  `select id, "tenantId", "partnerId", "logoUrl", "footerNotes", "signatoryName", "isActive", "createdAt", "updatedAt"
   from "PartnerInvoiceTemplate"
   where "tenantId" = $1 and "partnerId" = $2
   limit 1`,
  [tenantId, partnerId],
);

export async function upsertPartnerInvoiceTemplate(
  user: TenantUser,
  partnerId: string,
  input: { logoUrl?: string | null; footerNotes?: string | null; signatoryName?: string | null }
) {
  await assertFeatureEnabled(user.tenantId, "payoutsEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  await assertTenantModule(user, "PARTNERS");
  const existing = await getPartnerInvoiceTemplate(user, partnerId);
  const now = new Date().toISOString();
  if (existing) {
    return queryOne<any>(
      `update "PartnerInvoiceTemplate"
       set "logoUrl" = $1, "footerNotes" = $2, "signatoryName" = $3, "updatedAt" = $4
       where id = $5 and "tenantId" = $6
       returning id, "tenantId", "partnerId", "logoUrl", "footerNotes", "signatoryName", "isActive", "createdAt", "updatedAt"`,
      [input.logoUrl || null, input.footerNotes || null, input.signatoryName || null, now, existing.id, user.tenantId],
    );
  }

  const data = await queryOne<any>(
    `insert into "PartnerInvoiceTemplate"
      (id, "tenantId", "partnerId", "logoUrl", "footerNotes", "signatoryName", "isActive", "createdAt", "updatedAt")
     values ($1, $2, $3, $4, $5, $6, true, $7, $7)
     returning id, "tenantId", "partnerId", "logoUrl", "footerNotes", "signatoryName", "isActive", "createdAt", "updatedAt"`,
    [randomUUID(), user.tenantId, partnerId, input.logoUrl || null, input.footerNotes || null, input.signatoryName || null, now],
  );
  if (!data) throw new Error("PARTNER_INVOICE_TEMPLATE_INSERT_FAILED");
  return data;
}

// The next number of the partner, taken in one step: of two invoices at once the second waits for the first. It is part of
// the invoice's transaction, so a try that fails uses none.
async function getNextInvoiceNumber(tenantId: string, partnerProfile: any, defaultPattern: string | undefined, asOfDate: Date, client: Queryable) {
  const pattern = partnerProfile.invoiceNumberPattern || defaultPattern || "{prefix}-{counter}";
  const fy = pattern.includes("{fy}") ? getCurrentFinancialYear(asOfDate) : "";
  const row = await queryOne<{ counter: number }>(
    fy
      ? `update "PartnerProfile"
         set "invoiceNumberCountersByFy" = jsonb_set("invoiceNumberCountersByFy", array[$4::text], to_jsonb(coalesce(("invoiceNumberCountersByFy" ->> $4)::int, 0) + 1)), "updatedAt" = $1
         where "tenantId" = $2 and id = $3
         returning ("invoiceNumberCountersByFy" ->> $4)::int as counter`
      : `update "PartnerProfile"
         set "invoiceNumberCounter" = "invoiceNumberCounter" + 1, "updatedAt" = $1
         where "tenantId" = $2 and id = $3
         returning "invoiceNumberCounter" as counter`,
    [asOfDate.toISOString(), tenantId, partnerProfile.id, ...(fy ? [fy] : [])],
    client,
  );
  if (!row) throw new Error("PARTNER_PROFILE_NOT_FOUND");
  return formatInvoiceNumber(pattern, { prefix: partnerProfile.invoiceNumberPrefix, counter: row.counter, fy });
}

const lockPayout = (tenantId: string, payoutId: string, client: Queryable) => queryOne<any>(
  `select id, "tenantId", "payoutCycleId", "partnerId", "partnerOrganizationId", "totalCommissionAmount", status, "invoiceId"
   from "Payout"
   where "tenantId" = $1 and id = $2
   limit 1
   for update`,
  [tenantId, payoutId],
  client,
);

/** The invoice of a payout that the caller has locked, and the payout pointing at it. */
async function issueInvoice(user: TenantUser & { tenantId: string }, payout: any, settings: any, supersedesInvoiceId: string | null, client: Queryable) {
  const partnerProfile = await queryOne<any>(
    `select id, "userId", "legalBusinessName", gstin, "registeredAddress", "registeredState",
            "invoiceNumberPrefix", "invoiceNumberPattern"
     from "PartnerProfile"
     where "tenantId" = $1 and "userId" = $2
     limit 1`,
    [user.tenantId, payout.partnerId],
    client,
  );
  if (!partnerProfile) throw new Error("PARTNER_PROFILE_NOT_FOUND");
  const ledgerEntries = await listPayoutEntries(user.tenantId, payout.id, client);

  const isGstInvoice = !!partnerProfile.gstin;
  const taxSplit = computeTaxSplit(
    Number(payout.totalCommissionAmount ?? 0),
    Number(settings.gstRatePercent ?? 18),
    partnerProfile.registeredState,
    settings.companyState,
    isGstInvoice
  );

  const now = new Date();
  const invoiceNumber = await getNextInvoiceNumber(user.tenantId, partnerProfile, settings.invoiceNumberPattern, now, client);

  const supplierSnapshot = {
    legalBusinessName: partnerProfile.legalBusinessName,
    gstin: partnerProfile.gstin ?? null,
    registeredAddress: partnerProfile.registeredAddress ?? null,
    registeredState: partnerProfile.registeredState ?? null,
  };
  const recipientSnapshot = {
    companyLegalName: settings.companyLegalName,
    companyGstin: settings.companyGstin ?? null,
    companyAddress: settings.companyAddress ?? null,
    companyState: settings.companyState,
  };
  const lineItems = ledgerEntries.map((entry: any) => ({
    description: `Commission - ${entry.entryType}${entry.opportunityId ? ` (opportunity ${entry.opportunityId})` : ""}`,
    hsnSac: settings.defaultHsnSacCode ?? null,
    amount: entry.entryType === "CORRECTION_DEBIT" ? -Number(entry.commissionAmount) : Number(entry.commissionAmount),
  }));
  const createdAt = now.toISOString();

  const invoice = await queryOne<any>(
    `insert into "PartnerInvoice"
      (id, "tenantId", "partnerId", "payoutId", "invoiceNumber", "invoiceDate", "supplierSnapshot",
       "recipientSnapshot", "lineItems", "taxableValue", "cgstAmount", "sgstAmount", "igstAmount",
       "totalAmount", "isGstInvoice", "status", "supersedesInvoiceId", "generatedAt", "generatedBy", "createdAt")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, 'ISSUED', $16, $17, $18, $17)
     returning ${INVOICE_COLUMNS}`,
    [
      randomUUID(),
      user.tenantId,
      payout.partnerId,
      payout.id,
      invoiceNumber,
      createdAt,
      supplierSnapshot,
      recipientSnapshot,
      jsonbParam(lineItems),
      payout.totalCommissionAmount,
      taxSplit.cgstAmount,
      taxSplit.sgstAmount,
      taxSplit.igstAmount,
      taxSplit.totalAmount,
      isGstInvoice,
      supersedesInvoiceId,
      createdAt,
      user.id,
    ],
    client,
  ).catch((error) => {
    if (error?.code !== "23505") throw error;
    if (error.cause?.error?.constraint === "PartnerInvoice_payoutId_active_key") throw new UserError("PAYOUT_ALREADY_INVOICED", "This payout already has an invoice that isn't cancelled.");
    throw new UserError("INVOICE_NUMBER_TAKEN", `Invoice number ${invoiceNumber} is already on another invoice of this partner. Change the invoice number pattern in Payout rules, then try again.`);
  });
  if (!invoice) throw new Error("PARTNER_INVOICE_INSERT_FAILED");

  // First-time invoicing moves the payout to INVOICED; a reissue against an already
  // INVOICED/PAID payout just repoints invoiceId at the new document without touching
  // the payout's own status (PAID stays PAID -- reissuing the paper trail isn't a payment event).
  await query(
    `update "Payout" set "invoiceId" = $1, status = case when status = 'APPROVED' then 'INVOICED' else status end, "updatedAt" = $2 where "tenantId" = $3 and id = $4`,
    [invoice.id, createdAt, user.tenantId, payout.id],
    client,
  );
  await createAuditLog(user as any, "CREATE", "PARTNER_INVOICE", invoice.id, null, invoice, supersedesInvoiceId ? { supersedesInvoiceId } : null, client);
  return invoice;
}

/**
 * Draws the PDF of an invoice and keeps it. A step of its own after the invoice is saved (INT-06), which can be done again:
 * when it failed the first time, the next download does it. Everything but the partner's logo and footer is in the row.
 */
async function drawInvoicePdf(user: { id: string; tenantId: string }, invoiceId: string): Promise<{ invoice: any; file: Buffer }> {
  const invoice = await queryOne<any>(
    `select ${INVOICE_COLUMNS}, (select c."cycleLabel" from "Payout" p join "PayoutCycle" c on c.id = p."payoutCycleId" where p."tenantId" = i."tenantId" and p.id = i."payoutId") as "cycleLabel"
     from "PartnerInvoice" i where "tenantId" = $1 and id = $2 limit 1`,
    [user.tenantId, invoiceId],
  );
  if (!invoice) throw new Error("INVOICE_NOT_FOUND");
  const { cycleLabel, ...row } = invoice;
  const { renderPartnerInvoicePdf } = await import("@/lib/server/invoice-pdf");
  const file = await renderPartnerInvoicePdf({ invoice: row, cycleLabel: cycleLabel ?? "", template: await readInvoiceTemplate(user.tenantId, row.partnerId) });
  const storedFile = await writePrivateFile(`partner-invoices/${user.tenantId}/${row.partnerId}/${row.id}.pdf`, file, {
    bucket: "partner-invoices",
    contentType: "application/pdf",
  });
  await upsertFileObjectForTenant(user as TenantUser, {
    bucket: storedFile.bucket,
    storageKey: storedFile.storageKey,
    storageDriver: storedFile.driver,
    originalFilename: `partner-invoice-${row.invoiceNumber}.pdf`,
    contentType: storedFile.contentType,
    byteSize: storedFile.byteSize,
    checksum: storedFile.checksum,
    entityType: "PARTNER_INVOICE",
    entityId: row.id,
    visibility: "PRIVATE",
    metadata: { partnerId: row.partnerId, payoutId: row.payoutId, invoiceNumber: row.invoiceNumber },
  });
  await query(`update "PartnerInvoice" set "pdfStoragePath" = $1 where "tenantId" = $2 and id = $3`, [storedFile.storageKey, user.tenantId, row.id]);
  return { invoice: { ...row, pdfStoragePath: storedFile.storageKey }, file };
}

/** The saved invoice with its PDF; without one when that didn't work, which the next download makes good. */
async function withPdf(user: TenantUser & { tenantId: string }, invoice: any) {
  try {
    return (await drawInvoicePdf(user, invoice.id)).invoice;
  } catch (error) {
    logEvent("warn", "PARTNER_INVOICE_PDF_FAILED", { invoiceId: invoice.id, error: errorDetail(error).message });
    return invoice;
  }
}

// The one-click flow: a partner (or admin on their behalf) turns an APPROVED payout
// into an invoice. Requires PartnerPayoutSettings' company GST details to be filled
// in first — errors clearly rather than generating an invoice with blank fields.
// The number, the invoice and the payout are one step (INT-06), with the payout locked first, as in markPayoutPaid.
export async function generatePartnerInvoiceForPayout(user: TenantUser, payoutId: string) {
  const { tenantId } = user;
  if (!tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  await assertFeatureEnabled(tenantId, "payoutsEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  const settings = await getPartnerPayoutSettingsForTenant(user);
  const isAdmin = !!user.isTenantAdmin || !!user.isPlatformAdmin;
  const visiblePartnerUserIds = isAdmin ? [] : await getPayoutVisiblePartnerUserIds(user, settings);

  const invoice = await withTransaction(user as any, async (client) => {
    const payout = await lockPayout(tenantId, payoutId, client);
    if (!payout) return null;
    if (payout.status !== "APPROVED") throw new Error("PAYOUT_NOT_APPROVED");
    if (!settings?.companyLegalName || !settings?.companyState) throw new Error("COMPANY_GST_DETAILS_NOT_CONFIGURED");
    if (!isAdmin) {
      if (!visiblePartnerUserIds.includes(payout.partnerId)) throw new Error("PAYOUT_NOT_VISIBLE_FOR_USER");
      if (settings.allowPartnerSelfInvoice === false) throw new Error("PARTNER_SELF_INVOICE_DISABLED");
    }
    return issueInvoice({ ...user, tenantId }, payout, settings, null, client);
  });
  return invoice && withPdf({ ...user, tenantId }, invoice);
}

// Admin-only credit-note flow: cancels a mistakenly-issued invoice and immediately
// regenerates a fresh one (new invoice number, supersedesInvoiceId pointing at the
// cancelled one) against the same payout/cycle data. The cancelled invoice's PDF and
// row are kept forever for audit purposes -- never deleted, only marked CANCELLED.
// One step: when the new invoice can't be made, the old one was never cancelled.
export async function cancelAndReissuePartnerInvoice(user: TenantUser, invoiceId: string, reason: string) {
  const { tenantId } = user;
  if (!tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  if (!user.isTenantAdmin && !user.isPlatformAdmin) throw new Error("FORBIDDEN");
  if (typeof reason !== "string" || !reason.trim()) throw new Error("CANCELLATION_REASON_REQUIRED");
  await assertFeatureEnabled(tenantId, "payoutsEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  const settings = await getPartnerPayoutSettingsForTenant(user);

  const result = await withTransaction(user as any, async (client) => {
    const found = await queryOne<{ payoutId: string }>(`select "payoutId" from "PartnerInvoice" where "tenantId" = $1 and id = $2 limit 1`, [tenantId, invoiceId], client);
    if (!found) return null;
    // The payout before its invoice, as everywhere.
    const payout = await lockPayout(tenantId, found.payoutId, client);
    const existing = await queryOne<any>(`select ${INVOICE_COLUMNS} from "PartnerInvoice" where "tenantId" = $1 and id = $2 limit 1 for update`, [tenantId, invoiceId], client);
    if (!payout || !existing) return null;
    if (existing.status !== "ISSUED") throw new Error("INVOICE_ALREADY_CANCELLED");
    if (!settings?.companyLegalName || !settings?.companyState) throw new Error("COMPANY_GST_DETAILS_NOT_CONFIGURED");

    const cancelled = await queryOne<any>(
      `update "PartnerInvoice"
       set "status" = 'CANCELLED', "cancelledAt" = $1, "cancelledBy" = $2, "cancellationReason" = $3
       where "tenantId" = $4 and id = $5
       returning ${INVOICE_COLUMNS}`,
      [new Date().toISOString(), user.id, reason.trim(), tenantId, invoiceId],
      client,
    );
    if (!cancelled) throw new Error("PARTNER_INVOICE_CANCEL_FAILED");
    await createAuditLog(user as any, "UPDATE", "PARTNER_INVOICE", invoiceId, existing, cancelled, {
      cancellation: { reason: reason.trim() },
    }, client);
    return { cancelledInvoice: cancelled, newInvoice: await issueInvoice({ ...user, tenantId }, payout, settings, invoiceId, client) };
  });
  return result && { ...result, newInvoice: await withPdf({ ...user, tenantId }, result.newInvoice) };
}

export async function listPartnerInvoiceHistoryForPayout(user: TenantUser, payoutId: string) {
  if (!user.tenantId) return [];
  await assertFeatureEnabled(user.tenantId, "payoutsEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  return query<any>(
    `select ${INVOICE_COLUMNS} from "PartnerInvoice" where "tenantId" = $1 and "payoutId" = $2 order by "createdAt" asc`,
    [user.tenantId, payoutId],
  );
}

/** The PDF of an invoice, drawn now if it wasn't kept yet. `file` is null for somebody whose invoice it isn't: the route refuses. */
export async function getPartnerInvoicePdfSignedUrl(user: TenantUser, invoiceId: string) {
  if (!user.tenantId) return null;
  await assertFeatureEnabled(user.tenantId, "payoutsEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  const invoice = await queryOne<any>(
    `select id, "tenantId", "partnerId", "invoiceNumber", "pdfStoragePath"
     from "PartnerInvoice"
     where "tenantId" = $1 and id = $2
     limit 1`,
    [user.tenantId, invoiceId],
  );
  if (!invoice) return null;
  const about = { contentType: "application/pdf", partnerId: invoice.partnerId, invoiceNumber: invoice.invoiceNumber as string };
  if (!user.isTenantAdmin && !user.isPlatformAdmin && invoice.partnerId !== user.id) return { ...about, file: null };
  if (!invoice.pdfStoragePath) return { ...about, file: (await drawInvoicePdf({ id: user.id, tenantId: user.tenantId }, invoice.id)).file };
  const fileObject = await getFileObjectForEntity(user, {
    entityType: "PARTNER_INVOICE",
    entityId: invoice.id,
    bucket: "partner-invoices",
  });
  const file = await readPrivateFile(fileObject?.storageKey ?? invoice.pdfStoragePath);
  return { ...about, file, contentType: fileObject?.contentType ?? about.contentType };
}

// A genuine expiring signed URL (gap checklist: "true expiring signed URLs"), additive to the
// function above rather than replacing it -- that one is used for the existing authenticated
// inline-view route, unchanged, and this is a new, separate capability: a link an authenticated
// tenant admin or the owning partner can mint and share (e.g. paste into an email to the
// partner) that itself works without a live session, for exactly as long as the token says.
// The mint step still does the same ownership check the download route does today
// (`isTenantAdmin`/`isPlatformAdmin`/`partnerId === user.id`) -- only re-verified here since
// this is the new function that can hand out access to someone who won't have a session,
// unlike the existing route where an active session already proved that once per request.
export async function mintPartnerInvoiceDownloadToken(user: TenantUser, invoiceId: string, expiresInSeconds = 3600) {
  if (!user.tenantId) throw new Error("TENANT_REQUIRED");
  await assertFeatureEnabled(user.tenantId, "payoutsEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  const invoice = await queryOne<{ id: string; partnerId: string }>(
    `select id, "partnerId" from "PartnerInvoice" where "tenantId" = $1 and id = $2 limit 1`,
    [user.tenantId, invoiceId],
  );
  if (!invoice) throw new Error("INVOICE_NOT_FOUND");
  if (!user.isTenantAdmin && !user.isPlatformAdmin && invoice.partnerId !== user.id) throw new Error("FORBIDDEN");
  const { token, expiresAt } = generateSignedDownloadToken("partner-invoice", invoiceId, expiresInSeconds);
  return { token, expiresAt };
}

// The public, token-verified counterpart -- no session required, identified by invoiceId (a
// globally unique row id, the same "identified by an unguessable id" precedent the
// report-delivery public download route already established) plus a signature that proves it
// was actually minted by someone who passed the ownership check above, not just guessed.
export async function getPartnerInvoiceDownloadByToken(invoiceId: string, token: string | null) {
  const verification = verifySignedDownloadToken("partner-invoice", invoiceId, token);
  if (!verification.valid) throw new Error(`INVALID_TOKEN:${verification.reason}`);

  const invoice = await queryOneAsSystem<{ id: string; tenantId: string; partnerId: string | null; invoiceNumber: string; pdfStoragePath: string | null }>(
    `select id, "tenantId", "partnerId", "invoiceNumber", "pdfStoragePath" from "PartnerInvoice" where id = $1 limit 1`,
    [invoiceId],
  );
  if (!invoice) throw new Error("INVOICE_NOT_FOUND");
  const { tenantId, partnerId, pdfStoragePath } = invoice;
  return runInWorkspace(tenantId, async () => {
    // Payouts may have been switched off after the link was made (27 Dec 2026).
    await assertFeatureEnabled(tenantId, "payoutsEnabled");
    const fileObject = await getFileObjectForEntity({ tenantId } as TenantUser, {
      entityType: "PARTNER_INVOICE",
      entityId: invoice.id,
      bucket: "partner-invoices",
    });
    const kept = fileObject?.storageKey ?? pdfStoragePath;
    const file = kept ? await readPrivateFile(kept) : (await drawInvoicePdf({ id: partnerId ?? "", tenantId }, invoice.id)).file;
    // Nobody is signed in here, so the line is written for the partner the invoice belongs to and marked
    // as a link download, the way an export's link is (owner decision 10, 25 Dec 2026). Shown in Export activity.
    if (partnerId) {
      const { recordDirectDownload } = await import("@/lib/server/download-audit");
      await recordDirectDownload({ id: partnerId, tenantId }, "PARTNER_INVOICE", invoice.id, { viaSignedUrl: true });
    }
    return {
      file,
      contentType: fileObject?.contentType ?? "application/pdf",
      filename: safeContentDispositionFilename(`Invoice-${invoice.invoiceNumber}.pdf`, `invoice-${invoiceId}.pdf`),
    };
  });
}

export async function listPartnerInvoicesForPartner(user: TenantUser, partnerId: string) {
  if (!user.tenantId) return [];
  await assertFeatureEnabled(user.tenantId, "payoutsEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  const visiblePartnerUserIds = await getPayoutVisiblePartnerUserIds(user);
  if (!visiblePartnerUserIds.includes(partnerId)) return [];
  return query<any>(
    `select ${INVOICE_COLUMNS}
     from "PartnerInvoice"
     where "tenantId" = $1 and "partnerId" = any($2::text[])
     order by "createdAt" desc`,
    [user.tenantId, visiblePartnerUserIds],
  );
}

// CSV for the finance team, covering every partner in a cycle. Plain string
// building — no new dependency needed for a format this simple.
export async function generateCycleFinanceCsv(user: TenantUser, cycleId: string) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  // Lists every partner's payout, so a partner never gets it.
  const permissions = user.role && typeof user.role === "object" ? user.role.permissions : null;
  if (user.isPartner || permissions?.isPartnerRole) throw new Error("FORBIDDEN");
  await assertFeatureEnabled(user.tenantId, "payoutsEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  const payouts = await query<any>(
    `select id, "partnerId", "totalCommissionAmount", status, "paymentReference"
     from "Payout"
     where "tenantId" = $1 and "payoutCycleId" = $2`,
    [user.tenantId, cycleId],
  );
  if (!payouts.length) return "Partner Name,Email,GSTIN,Amount,Status,Invoice Number,Payment Reference\n";

  const partnerIds = payouts.map((p: any) => p.partnerId);
  const [users, profiles, invoices] = await Promise.all([
    query<any>('select id, name, email from "User" where "tenantId" = $1 and id = any($2::text[])', [user.tenantId, partnerIds]),
    query<any>('select "userId", "legalBusinessName", gstin from "PartnerProfile" where "tenantId" = $1 and "userId" = any($2::text[])', [
      user.tenantId,
      partnerIds,
    ]),
    query<any>(
      `select "payoutId", "invoiceNumber" from "PartnerInvoice"
       where "tenantId" = $1 and "payoutId" = any($2::text[]) and "status" = 'ISSUED'`,
      [user.tenantId, payouts.map((p: any) => p.id)],
    ),
  ]);
  const userMap = new Map(users.map((row) => [row.id, row]));
  const profileMap = new Map(profiles.map((row) => [row.userId, row]));
  const invoiceMap = new Map(invoices.map((inv) => [inv.payoutId, inv.invoiceNumber]));

  const rows = payouts.map((payout: any) => {
    const profile = profileMap.get(payout.partnerId);
    const user2 = userMap.get(payout.partnerId);
    return [
      escapeCsv(profile?.legalBusinessName ?? user2?.name ?? payout.partnerId),
      escapeCsv(user2?.email ?? ""),
      escapeCsv(profile?.gstin ?? "Unregistered"),
      payout.totalCommissionAmount,
      payout.status,
      escapeCsv(invoiceMap.get(payout.id) ?? ""),
      escapeCsv(payout.paymentReference ?? ""),
    ].join(",");
  });

  return ["Partner Name,Email,GSTIN,Amount,Status,Invoice Number,Payment Reference", ...rows].join("\n");
}

// The answers of the routes to what generate and reissue refuse with a code. The rest are written where they are thrown.
const REFUSED: Record<string, string> = {
  PAYOUT_NOT_APPROVED: "Only an approved payout without an invoice can get one. Reload the page to see where this payout stands.",
  COMPANY_GST_DETAILS_NOT_CONFIGURED: "The company's legal name and state are missing in Payout rules. An admin has to fill them in first.",
  PARTNER_SELF_INVOICE_DISABLED: "Partners can't make their own invoices in this workspace. An admin can allow it in the payout settings.",
  PARTNER_PROFILE_NOT_FOUND: "This partner has no partner profile any more, so an invoice can't be made.",
  CANCELLATION_REASON_REQUIRED: "Give a reason for cancelling the invoice.",
  INVOICE_ALREADY_CANCELLED: "This invoice has already been cancelled. Reload the page to see the new one.",
};
/** For `onError` of an invoice route: the sentence for a refusal, or null when it isn't one. */
export function invoiceRefusal(error: unknown) {
  const sentence = error instanceof Error ? REFUSED[error.message] : undefined;
  return sentence ? userMessage(sentence) : null;
}
