// Portal payments: what the rest of the CRM uses. NOT TRIED WITH A REAL GATEWAY ACCOUNT (see gateways/types.ts).
//
//   ensureCharges(tx, submission, "START" | "SUBMIT" | "STAGE", stageId?)   in the transaction that starts, sends in or moves a submission, and with START again when its subject changes
//   unpaidNeeded(tenantId, submissionId, "SUBMIT" | "STAGE", stageId?, tx?) before sending in / before moving to `stageId`: what has to be paid first
//   chargesForSubmission(tx, tenantId, submissionId), chargeTodo(tenantId, ids), feesForPortal(tenantId, portalId, programId?)
//   onPaymentChanged.push(change => …)                                      messages, timeline, automations; use change.key to do your part once
//   deliverPaymentChanges(tenantId)                                         after your own commit, to be told at once
//   erasePayerContact(tx, tenantId, accountId)                              when a person is erased
//   sweepPortalPayments()                                                   the worker, every minute or two
export { chargesForAccount, chargesForSubmission, chargeTodo, ensureCharges, erasePayerContact, feesForPortal, unpaidNeeded, type ChargedSubmission, type ChargeTrigger } from "./charges";
export { deliverPaymentChanges, onPaymentChanged, type PaymentChange, type PaymentEvent } from "./common";
export { sweepPortalPayments, type SweepResult } from "./sweep";
