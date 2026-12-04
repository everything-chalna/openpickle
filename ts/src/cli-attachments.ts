import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { basename } from "node:path";
import { AttachmentRejected, MAX_ATTACHMENTS, checkedAttachmentType, type AttachmentFile } from "./attachment.ts";
import type { PickleClient } from "./client.ts";
import type { HistoryItem } from "./types.ts";

export function parseSendArgs(args: string[]) {
  const paths: string[] = [];
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      rest.push(...args.slice(i + 1));
      break;
    }
    if (arg === "--file" || arg.startsWith("--file=")) {
      const path = arg === "--file" ? args[++i] : arg.slice("--file=".length);
      if (!path) throw new Error("--file needs a path");
      paths.push(path);
    } else {
      rest.push(arg);
    }
  }
  const [room, ...words] = rest;
  if (!room || (words.length === 0 && paths.length === 0)) throw new Error("send <room> [--] <text> | send <room> [text] --file <path>...");
  if (paths.length > MAX_ATTACHMENTS) throw new Error(`at most ${MAX_ATTACHMENTS} files per message, got ${paths.length}`);
  return { room, text: words.join(" "), paths };
}

export function readAttachment(path: string): AttachmentFile {
  const name = basename(path);
  // Opening a FIFO must not wait for a writer before we can inspect the descriptor.
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new AttachmentRejected(`${name}: not a regular file`);
    const mimeType = checkedAttachmentType(name, stat.size);
    const bytes = new Uint8Array(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const n = readSync(fd, bytes, length, bytes.length - length, null);
      if (n === 0) break;
      length += n;
    }
    if (length !== stat.size) throw new AttachmentRejected(`${name}: file size changed while reading`);
    return { name, mimeType, bytes: bytes.subarray(0, length) };
  } finally {
    closeSync(fd);
  }
}

type UploadClient = Pick<PickleClient, "uploadAttachment" | "registerPendingAttachment" | "releasePendingAttachment">;

export async function uploadForSend(pickle: UploadClient, files: AttachmentFile[]): Promise<string[]> {
  const refs: string[] = [];
  const pending = new Set<string>();
  try {
    for (const file of files) {
      const id = crypto.randomUUID();
      const { ref } = await pickle.uploadAttachment(file, id);
      // A lost response does not mean registration failed at the server.
      pending.add(id);
      await pickle.registerPendingAttachment(ref, id);
      refs.push(ref);
    }
    for (const id of pending) {
      await pickle.releasePendingAttachment(id);
      pending.delete(id);
    }
    return refs;
  } catch (error) {
    for (const id of pending) {
      try {
        await pickle.releasePendingAttachment(id);
      } catch (cleanupError) {
        console.error(`Could not release pending upload ${id}:`, cleanupError);
      }
    }
    throw error;
  }
}

export function attachmentPaths(item: HistoryItem): Set<string> {
  return new Set([...(item.attachments ?? []), ...(item.files ?? []), ...Object.keys(item.image_meta ?? {}), ...Object.keys(item.file_meta ?? {})]);
}
