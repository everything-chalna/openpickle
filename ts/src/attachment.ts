// Local files to send as message attachments, and the limits checked before uploading.
// See docs/file-attachments.md. Mirrors crates/openpickle-api/src/attachment.rs.

/**
 * Whether `PickleClient.uploadAttachment` matches captured iOS traffic. It does not yet: the path
 * comes from the iOS binary, the body shape is assumed. Apps must not send a guessed upload to the
 * live server while this is false.
 */
export const ATTACHMENT_UPLOAD_VERIFIED = false;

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
  return dot === -1 ? undefined : TYPES[name.slice(dot + 1).toLowerCase()];
}

/** Checks a file named `name` (its extension decides the type) holding `bytes`. */
export function attachmentFile(name: string, bytes: Uint8Array<ArrayBuffer>): AttachmentFile {
  const type = mimeType(name);
  if (type === undefined) throw new AttachmentRejected(`${name}: this file type cannot be attached`);
  if (bytes.length === 0) throw new AttachmentRejected(`${name}: empty files cannot be attached`);
  if (bytes.length > MAX_ATTACHMENT_BYTES) {
    throw new AttachmentRejected(`${name}: ${bytes.length} bytes is over the ${MAX_ATTACHMENT_BYTES}-byte limit`);
  }
  return { name, mimeType: type, bytes };
}
