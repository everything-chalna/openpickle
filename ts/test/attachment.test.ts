import { expect, test } from "bun:test";
import { AttachmentRejected, MAX_ATTACHMENT_BYTES, attachmentFile, mimeType } from "../src/attachment.ts";
import { PickleClient } from "../src/client.ts";

function recorder(body: string) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(body, { headers: { "content-type": "application/json" } });
  }) as unknown as typeof globalThis.fetch;
  return { calls, fetch };
}

test("the extension decides the type whatever its case", () => {
  expect(attachmentFile("봄 소풍.JPG", new Uint8Array([1])).mimeType).toBe("image/jpeg");
  expect(mimeType("report.pdf")).toBe("application/pdf");
  expect(mimeType("clip.mov")).toBeUndefined();
  expect(mimeType("README")).toBeUndefined();
});

test("empty, oversized and unknown files are rejected by name", () => {
  expect(() => attachmentFile("a.png", new Uint8Array())).toThrow(new AttachmentRejected("a.png: empty files cannot be attached"));
  expect(() => attachmentFile("a.png", new Uint8Array(MAX_ATTACHMENT_BYTES + 1))).toThrow(AttachmentRejected);
  expect(attachmentFile("a.png", new Uint8Array(MAX_ATTACHMENT_BYTES)).bytes.length).toBe(MAX_ATTACHMENT_BYTES);
  expect(() => attachmentFile("a.exe", new Uint8Array([1]))).toThrow(new AttachmentRejected("a.exe: this file type cannot be attached"));
});

test("uploadAttachment posts one multipart part with the file", async () => {
  const { calls, fetch } = recorder('{"id":"p1"}');
  const pickle = new PickleClient({ accessToken: "t", fetch });
  const answer = await pickle.uploadAttachment(attachmentFile("봄 소풍.png", new TextEncoder().encode("PNG")));
  expect(answer).toEqual({ id: "p1" });
  const [call] = calls;
  expect(new URL(call!.url).pathname).toBe("/api/attachments/pending");
  expect(call!.init.method).toBe("POST");
  const headers = call!.init.headers as Record<string, string>;
  expect(headers.Authorization).toBe("Bearer t");
  expect(Object.keys(headers).some((name) => name.toLowerCase() === "content-type")).toBe(false);
  const form = call!.init.body as FormData;
  const part = form.get("file") as File;
  expect([...form.keys()]).toEqual(["file"]);
  expect(part.name).toBe("봄 소풍.png");
  expect(part.type).toBe("image/png");
  expect(await part.text()).toBe("PNG");
});

test("sendMessage sends attachments only when there are some", async () => {
  const { calls, fetch } = recorder('{"status":"ok","responder":"chat","seq":null}');
  const pickle = new PickleClient({ accessToken: "t", fetch });
  await pickle.sendMessage("room-1", "", { clientMsgId: "m1", attachments: [] });
  await pickle.sendMessage("room-1", "", { clientMsgId: "m2", attachments: ["attachments/2026-12-04/a.png"] });
  expect(calls.map((call) => JSON.parse(String(call.init.body)))).toEqual([
    { text: "", client_msg_id: "m1", in_call: false },
    { text: "", client_msg_id: "m2", in_call: false, attachments: ["attachments/2026-12-04/a.png"] },
  ]);
});
