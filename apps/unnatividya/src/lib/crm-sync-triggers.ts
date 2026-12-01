// Q11 (facts plan Wave 3): when a lead is sent to the CRM automatically. No database imports, so
// the CMS form can use it too.
export const CRM_AUTO_PUSH_TRIGGERS = ["OFF", "ON_SAVE", "AFTER_EMAIL_VERIFIED"] as const;
export type CrmAutoPushTrigger = typeof CRM_AUTO_PUSH_TRIGGERS[number];
export const CRM_AUTO_PUSH_LABEL: Record<CrmAutoPushTrigger, string> = {
  OFF: "Off: send leads by hand from the lead page",
  ON_SAVE: "When the learner saves their contact details",
  AFTER_EMAIL_VERIFIED: "After the learner verifies their email code",
};
