// Files WhatsApp accepts from a business (Meta's media reference, checked 22 Dec 2026). Browser-safe.

const MB = 1024 * 1024;
export type FileKind = "IMAGE" | "VIDEO" | "AUDIO" | "DOCUMENT";
type FileType = { kind: FileKind; mimeType: string; maxBytes: number };

// Meta allows documents up to 100 MB; the CRM's own upload limit is 25 MB (attachment policy, web server).
const doc = (mimeType: string): FileType => ({ kind: "DOCUMENT", mimeType, maxBytes: 25 * MB });
const TYPES: Record<string, FileType> = {
  jpg: { kind: "IMAGE", mimeType: "image/jpeg", maxBytes: 5 * MB }, jpeg: { kind: "IMAGE", mimeType: "image/jpeg", maxBytes: 5 * MB },
  png: { kind: "IMAGE", mimeType: "image/png", maxBytes: 5 * MB }, webp: { kind: "IMAGE", mimeType: "image/webp", maxBytes: 5 * MB },
  mp4: { kind: "VIDEO", mimeType: "video/mp4", maxBytes: 16 * MB }, "3gp": { kind: "VIDEO", mimeType: "video/3gpp", maxBytes: 16 * MB },
  mp3: { kind: "AUDIO", mimeType: "audio/mpeg", maxBytes: 16 * MB }, m4a: { kind: "AUDIO", mimeType: "audio/mp4", maxBytes: 16 * MB },
  aac: { kind: "AUDIO", mimeType: "audio/aac", maxBytes: 16 * MB }, amr: { kind: "AUDIO", mimeType: "audio/amr", maxBytes: 16 * MB }, ogg: { kind: "AUDIO", mimeType: "audio/ogg", maxBytes: 16 * MB },
  pdf: doc("application/pdf"), txt: doc("text/plain"),
  doc: doc("application/msword"), docx: doc("application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
  xls: doc("application/vnd.ms-excel"), xlsx: doc("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
  ppt: doc("application/vnd.ms-powerpoint"), pptx: doc("application/vnd.openxmlformats-officedocument.presentationml.presentation"),
};
export const FILE_ACCEPT = Object.keys(TYPES).map((extension) => `.${extension}`).join(",");

/**
 * What the picture, video or file on top of a template takes (W15; Meta's template reference, read 26 Dec
 * 2026): a JPG or PNG picture, an MP4 or 3GP video, or a document. The size limits are the chat's.
 */
export type HeaderMedia = "IMAGE" | "VIDEO" | "DOCUMENT";
export function headerFileFits(media: HeaderMedia, mimeType: string, kind: FileKind): boolean {
  if (media === "IMAGE") return mimeType === "image/jpeg" || mimeType === "image/png";
  if (media === "VIDEO") return kind === "VIDEO";
  return kind === "DOCUMENT";
}
/** For a file picker: the endings a heading of this kind takes. */
export const headerAccept = (media: HeaderMedia) => Object.entries(TYPES).filter(([, type]) => headerFileFits(media, type.mimeType, type.kind)).map(([extension]) => `.${extension}`).join(",");
/** In words, for the line under a file picker. */
export const HEADER_FILE_HELP: Record<HeaderMedia, string> = { IMAGE: "A JPG or PNG picture, up to 5 MB.", VIDEO: "An MP4 video, up to 16 MB.", DOCUMENT: "A PDF, Word, Excel, PowerPoint or text file, up to 25 MB." };
/**
 * The sample of a heading's picture, video or file that Meta reviews a new template with (owner, 26 Dec
 * 2026). It is given to Meta through its Resumable Upload API, which takes fewer types than a heading can
 * later be sent with: PDF, JPG, PNG and MP4 only (Meta's "Upload a file" guide, read 26 Dec 2026). The size
 * limits are the heading's own.
 */
const SAMPLE_TYPES = new Set(["application/pdf", "image/jpeg", "image/png", "video/mp4"]);
export const sampleFileFits = (media: HeaderMedia, mimeType: string, kind: FileKind) => SAMPLE_TYPES.has(mimeType) && headerFileFits(media, mimeType, kind);
/** For a file picker: the endings a sample of this kind may have. */
export const sampleAccept = (media: HeaderMedia) => Object.entries(TYPES).filter(([, type]) => sampleFileFits(media, type.mimeType, type.kind)).map(([extension]) => `.${extension}`).join(",");
export const SAMPLE_FILE_HELP: Record<HeaderMedia, string> = { IMAGE: "A JPG or PNG picture, up to 5 MB.", VIDEO: "An MP4 video, up to 16 MB.", DOCUMENT: "A PDF, up to 25 MB." };
export const SAMPLE_NAMES: Record<HeaderMedia, string> = { IMAGE: "picture", VIDEO: "video", DOCUMENT: "file" };
/** What is wrong with the chosen sample, by its name and size, in words for the form; null when Meta would take it. */
export function sampleFileProblem(media: HeaderMedia, file: { name: string; size: number } | null | undefined): string | null {
  if (!file) return `Choose a sample ${SAMPLE_NAMES[media]}: Meta reviews the template with it.`;
  const checked = checkFile(file.name, file.size);
  if (!checked.ok && checked.code === "FILE_EMPTY") return "The sample file is empty.";
  if (!checked.ok || !sampleFileFits(media, checked.type.mimeType, checked.type.kind)) return `The sample ${SAMPLE_NAMES[media]} can't be used. Meta takes ${SAMPLE_FILE_HELP[media].charAt(0).toLowerCase()}${SAMPLE_FILE_HELP[media].slice(1)}`;
  return null;
}
export const MAX_CAPTION_LENGTH = 1024;
/** Meta's largest file from a customer. */
export const MAX_RECEIVED_BYTES = 100 * MB;
/**
 * What one chat may send us in 24 hours before the CRM stops copying its files from Meta. Anyone who has
 * the business number can send files, and each can be 100 MB: without a cap a stranger could fill the
 * workspace's storage. A real customer sends a few photos and PDFs a day; 200 files or 300 MB is far
 * beyond that. The message itself is always kept; only the file isn't downloaded.
 */
export const MAX_RECEIVED_FILES_PER_CHAT_PER_DAY = 200;
export const MAX_RECEIVED_BYTES_PER_CHAT_PER_DAY = 300 * MB;

/** Why a received file wasn't copied from Meta, in words for the chat. Never tried again by itself. */
export const NOT_DOWNLOADED = {
  DAILY_LIMIT: "Not downloaded: this chat has sent more files today than the CRM takes in a day. Ask the customer to send it again tomorrow.",
  STORAGE_FULL: "Not downloaded: this workspace's file storage is full. Ask an admin to free some space, then ask the customer to send it again.",
} as const;
export type NotDownloadedReason = keyof typeof NOT_DOWNLOADED;
export const notDownloadedMessage = (reason: string | null | undefined): string | null => (reason && Object.hasOwn(NOT_DOWNLOADED, reason) ? NOT_DOWNLOADED[reason as NotDownloadedReason] : null);

/**
 * Whether one more received file fits in the chat's day, and how large it may be. `size` is what Meta
 * says the file weighs (null when it doesn't say: the download itself is then cut off at what is left).
 */
export function receivedFileRoom(today: { files: number; bytes: number }, size: number | null): { ok: true; maxBytes: number } | { ok: false } {
  const left = MAX_RECEIVED_BYTES_PER_CHAT_PER_DAY - today.bytes;
  if (today.files >= MAX_RECEIVED_FILES_PER_CHAT_PER_DAY || left <= 0 || (size !== null && size > left)) return { ok: false };
  return { ok: true, maxBytes: Math.min(MAX_RECEIVED_BYTES, left) };
}

export const FILE_ERRORS = {
  FILE_TYPE: "WhatsApp doesn't take this type of file. Send a photo (JPG, PNG), PDF, Word, Excel, PowerPoint, text, MP3, M4A, OGG or MP4 file.",
  FILE_EMPTY: "This file is empty.",
  FILE_TOO_LARGE: "This file is too large. The limit is 5 MB for photos, 16 MB for audio and video, and 25 MB for documents.",
  FILE_CONTENT: "This file's content doesn't match its name. Save it again in the right format and try once more.",
} as const;
export type FileErrorCode = keyof typeof FILE_ERRORS;

export function checkFile(name: string, size: number): { ok: true; type: FileType } | { ok: false; code: FileErrorCode } {
  const type = TYPES[/\.([A-Za-z0-9]{1,5})$/.exec(name.trim())?.[1].toLowerCase() ?? ""];
  if (!type) return { ok: false, code: "FILE_TYPE" };
  if (size <= 0) return { ok: false, code: "FILE_EMPTY" };
  if (size > type.maxBytes) return { ok: false, code: "FILE_TOO_LARGE" };
  return { ok: true, type };
}

const ascii = (bytes: Uint8Array, start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end));
/** Whether the first bytes fit the type. The CRM has no virus scanner; this only stops a file posing as another type. */
export function contentMatches(mimeType: string, bytes: Uint8Array): boolean {
  const starts = (...values: number[]) => values.every((value, index) => bytes[index] === value);
  switch (mimeType) {
    case "image/jpeg": return starts(0xff, 0xd8, 0xff);
    case "image/png": return starts(0x89, 0x50, 0x4e, 0x47);
    case "image/webp": return ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP";
    case "video/mp4": case "video/3gpp": case "audio/mp4": return ascii(bytes, 4, 8) === "ftyp";
    case "audio/mpeg": return ascii(bytes, 0, 3) === "ID3" || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0);
    case "audio/aac": return bytes[0] === 0xff && (bytes[1] & 0xf0) === 0xf0;
    case "audio/amr": return ascii(bytes, 0, 5) === "#!AMR";
    case "audio/ogg": return ascii(bytes, 0, 4) === "OggS";
    case "application/pdf": return ascii(bytes, 0, 5) === "%PDF-";
    case "text/plain": return !bytes.subarray(0, 4096).includes(0);
    case "application/msword": case "application/vnd.ms-excel": case "application/vnd.ms-powerpoint": return starts(0xd0, 0xcf, 0x11, 0xe0);
    default: return mimeType.startsWith("application/vnd.openxmlformats-") && starts(0x50, 0x4b, 0x03, 0x04);
  }
}

const EXTENSIONS: Record<string, string> = Object.fromEntries(Object.entries(TYPES).reverse().map(([extension, type]) => [type.mimeType, extension]));
/** "audio/ogg; codecs=opus" as the plain type, when it is one the CRM knows; else null (served as a download only). */
export function knownMimeType(value: string | null | undefined): string | null {
  const plain = String(value ?? "").split(";")[0].trim().toLowerCase();
  return EXTENSIONS[plain] ? plain : null;
}
export const extensionFor = (mimeType: string | null) => (mimeType ? EXTENSIONS[mimeType] ?? "bin" : "bin");

export function fileSize(bytes: number | null): string {
  if (!bytes) return "";
  return bytes < MB ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / MB).toFixed(1)} MB`;
}
