import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_ATTACHMENT_BYTES, attachmentFile } from "../src/attachment.ts";
import { attachmentPaths, parseSendArgs, readAttachment, uploadForSend } from "../src/cli-attachments.ts";

test("-- separates literal send text from file options", () => {
  expect(parseSendArgs(["room", "--", "--file=data.txt", "--file", "note.pdf"])).toEqual({
    room: "room", text: "--file=data.txt --file note.pdf", paths: [],
  });
  expect(parseSendArgs(["room", "--file", "a.pdf", "picture", "--file=b.jpg"])).toEqual({
    room: "room", text: "picture", paths: ["a.pdf", "b.jpg"],
  });
  expect(() => parseSendArgs(["room", "--file="])).toThrow();
});

test("the CLI reads bounded regular files and sends only the basename", () => {
  const dir = mkdtempSync(join(tmpdir(), "pickle-attachments-"));
  try {
    const path = join(dir, "note.txt");
    writeFileSync(path, "hello");
    const file = readAttachment(path);
    expect(file.name).toBe("note.txt");
    expect(new TextDecoder().decode(file.bytes)).toBe("hello");
    truncateSync(path, MAX_ATTACHMENT_BYTES + 1);
    expect(() => readAttachment(path)).toThrow(/over the .* limit/);
    const subdir = join(dir, "folder.txt");
    mkdirSync(subdir);
    expect(() => readAttachment(subdir)).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed pending registration releases every attempted registration", async () => {
  const registrations: string[] = [];
  const releases: string[] = [];
  const failure = new Error("lost registration response");
  const file = attachmentFile("a.txt", new Uint8Array([1]));
  const batch = uploadForSend({
    async uploadAttachment(_file, id) { return { status: "ok", ref: `attachments/${id}.txt` }; },
    async registerPendingAttachment(_ref, id) {
      registrations.push(id);
      if (registrations.length === 2) throw failure;
      return { status: "ok" };
    },
    async releasePendingAttachment(id) { releases.push(id); return { status: "ok" }; },
  }, [file, file]);
  await expect(batch).rejects.toBe(failure);
  expect(registrations).toHaveLength(2);
  expect(releases).toEqual(registrations);
});

test("the CLI lists documents with or without file metadata once", () => {
  expect([...attachmentPaths({
    role: "user", id: "m1", seq: 1, at: 1,
    files: ["a.pdf", "b.pdf"], file_meta: { "a.pdf": { name: "a.pdf", size: 5 } },
  })]).toEqual(["a.pdf", "b.pdf"]);
});
