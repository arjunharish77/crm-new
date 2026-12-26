// Shared by the server and the Recycle bin page.
export const RECYCLE_BIN_DAYS = 30;
export const RECYCLE_BIN_MAX_IDS = 500;

export type RecycleBinType = "LEAD" | "OPPORTUNITY";
export type RecycleBinEntry = {
  id: string; recordType: RecycleBinType; recordId: string; name: string;
  deletedByName: string | null; deletedAt: string; expiresAt: string;
};
export type RestoreResult = { restored: number; failed: Array<{ id: string; name: string; reason: string }> };

/** Whole days until it is gone for good, never below 0. */
export const daysLeft = (expiresAt: string, now = Date.now()) => Math.max(0, Math.ceil((new Date(expiresAt).getTime() - now) / 86_400_000));
