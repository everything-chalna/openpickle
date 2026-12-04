// Local files to send as message attachments, and the limits checked before uploading.
// See docs/file-attachments.md. Mirrors crates/openpickle-api/src/attachment.rs.

/** Files one message may carry. Assumed: the iOS queue has a `queue_limit` whose value is unknown. */
export const MAX_ATTACHMENTS = 10;

/** The largest file accepted. Assumed: no server limit has been seen. */
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

const TYPES: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  heic: "image/heic",
  gif: "image/gif",
  webp: "image/webp",
  pdf: "application/pdf",
  txt: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

/** A file checked against the limits, ready to upload. Make one with `attachmentFile`. */
export interface AttachmentFile {
  readonly name: string;
  readonly mimeType: string;
  readonly bytes: Uint8Array<ArrayBuffer>;
}

/** Why a file cannot be attached; the message names the file. */
export class AttachmentRejected extends Error {
  override readonly name = "AttachmentRejected";
}

/** The MIME type of an accepted file name, from its extension; undefined when it is not accepted. */
export function mimeType(name: string): string | undefined {
  const dot = name.lastIndexOf(".");
  const ext = name.slice(dot + 1).toLowerCase();
  return dot !== -1 && Object.hasOwn(TYPES, ext) ? TYPES[ext] : undefined;
}

/** Checks a file's name and size and returns its upload MIME type. */
export function checkedAttachmentType(name: string, size: number): string {
  const type = mimeType(name);
  if (type === undefined) throw new AttachmentRejected(`${name}: this file type cannot be attached`);
  if (size === 0) throw new AttachmentRejected(`${name}: empty files cannot be attached`);
  if (size > MAX_ATTACHMENT_BYTES) {
    throw new AttachmentRejected(`${name}: ${size} bytes is over the ${MAX_ATTACHMENT_BYTES}-byte limit`);
  }
  return type;
}

/** Checks a file named `name` (its extension decides the type) holding `bytes`. */
export function attachmentFile(name: string, bytes: Uint8Array<ArrayBuffer>): AttachmentFile {
  return { name, mimeType: checkedAttachmentType(name, bytes.length), bytes };
}
