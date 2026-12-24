/** The page that opens a scheduled report's file, after sign-in. Report emails link to it. */
export function reportFilePath(deliveryId: string): string {
  return `/dashboard/reports/files/${encodeURIComponent(deliveryId)}`;
}
