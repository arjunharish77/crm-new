import { getFileStorageDriver, readPrivateFile } from "@/lib/storage/file-storage";
import { getS3ObjectTags } from "@/lib/storage/s3-storage";

// Files from strangers and the malware scanner (owner, 29 and 30 Dec 2026: AWS GuardDuty Malware Protection for S3).
// GuardDuty scans every new object under the folder below by itself and writes its answer as a tag on the object; the
// worker reads that tag. Nobody, staff or student, can open a file before the answer is "no threats".
//
// FILE_SCANNER: "guardduty" once the scanner is switched on in AWS (docs/ops/OPERATIONS.md section 4); empty: no scanner, and a live portal
// takes no files. "test" looks for the harmless standard test text and works on a developer's computer only.

export const INCOMING_FOLDER = "portals-incoming";
export type ScanAnswer = "CLEAN" | "INFECTED" | "UNREADABLE" | "WAITING";
const TAG = "GuardDutyMalwareScanStatus";
// The standard harmless test file every scanner reports. In two halves, so that no scanner reports this source file.
const TEST_TEXT = ["X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR", "-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*"].join("");

const scanner = (): "guardduty" | "test" | null => {
  const wanted = (process.env.FILE_SCANNER ?? "").trim().toLowerCase();
  if (wanted === "guardduty") return getFileStorageDriver() === "s3" ? "guardduty" : null;
  return wanted === "test" && process.env.NODE_ENV !== "production" ? "test" : null;
};
export const scannerReady = () => scanner() !== null;

export async function scanAnswer(storageKey: string): Promise<ScanAnswer> {
  const kind = scanner();
  if (kind === "test") return (await readPrivateFile(storageKey)).includes(TEST_TEXT) ? "INFECTED" : "CLEAN";
  if (kind !== "guardduty") return "WAITING";
  const tags = await getS3ObjectTags(storageKey);
  if (!tags) return "UNREADABLE";
  switch (tags[TAG]) {
    case "NO_THREATS_FOUND": return "CLEAN";
    case "THREATS_FOUND": return "INFECTED";
    // A file with a password, or one it can't open: never let through as clean.
    case "UNSUPPORTED": return "UNREADABLE";
    default: return "WAITING"; // Not there yet, or ACCESS_DENIED / FAILED, which can still come right.
  }
}
