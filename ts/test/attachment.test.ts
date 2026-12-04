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
  expect(mimeType("photo.constructor")).toBeUndefined();
  expect(mimeType("photo.__proto__")).toBeUndefined();
  expect(mimeType("README")).toBeUndefined();
});

test("empty, oversized and unknown files are rejected by name", () => {
  expect(() => attachmentFile("a.png", new Uint8Array())).toThrow(new AttachmentRejected("a.png: empty files cannot be attached"));
  expect(() => attachmentFile("a.png", new Uint8Array(MAX_ATTACHMENT_BYTES + 1))).toThrow(AttachmentRejected);
  expect(attachmentFile("a.png", new Uint8Array(MAX_ATTACHMENT_BYTES)).bytes.length).toBe(MAX_ATTACHMENT_BYTES);
  expect(() => attachmentFile("a.exe", new Uint8Array([1]))).toThrow(new AttachmentRejected("a.exe: this file type cannot be attached"));
});

test("uploads, registers and releases an attachment as the app does", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const body = new URL(url).pathname === "/api/attachments"
      ? '{"status":"ok","ref":"attachments/2026-12-04/photo-test-0f1e.jpg"}'
      : '{"status":"ok"}';
    return new Response(body, { headers: { "content-type": "application/json" } });
  }) as unknown as typeof globalThis.fetch;
  const pickle = new PickleClient({ accessToken: "t", fetch });

  const uploaded = await pickle.uploadAttachment(attachmentFile("봄 소풍.jpg", new TextEncoder().encode("JPEG")), "u-1");
  await pickle.registerPendingAttachment(uploaded.ref, "u-1");
  await pickle.releasePendingAttachment("u-1");

  expect(uploaded.ref).toBe("attachments/2026-12-04/photo-test-0f1e.jpg");
  const [upload, pending, release] = calls;
  const url = new URL(upload!.url);
  expect([upload!.init.method, url.pathname, url.search]).toEqual([
    "POST",
    "/api/attachments",
    "?filename=%EB%B4%84%20%EC%86%8C%ED%92%8D.jpg&upload_id=u-1",
  ]);
  expect(new TextDecoder().decode(upload!.init.body as Uint8Array)).toBe("JPEG");
  expect(upload!.init.redirect).toBe("error");
  const headers = upload!.init.headers as Record<string, string>;
  expect(headers["Content-Type"]).toBe("image/jpeg");
  expect(headers["Upload-Complete"]).toBe("?1");
  expect(headers["Upload-Draft-Interop-Version"]).toBe("6");
  expect(headers.Authorization).toBe("Bearer t");
  expect(headers["X-Client-Version"]).toBeUndefined();

  expect([pending!.init.method, new URL(pending!.url).pathname]).toEqual(["POST", "/api/attachments/pending"]);
  expect(JSON.parse(String(pending!.init.body))).toEqual({ ref: "attachments/2026-12-04/photo-test-0f1e.jpg", upload_id: "u-1" });
  expect([release!.init.method, new URL(release!.url).pathname, release!.init.body]).toEqual([
    "DELETE",
    "/api/attachments/pending/u-1",
    undefined,
  ]);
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

test("history lists a sent document under files", async () => {
  const { fetch } = recorder(
    JSON.stringify({
      v: 1,
      messages: [{ role: "user", id: "m", text: "보고서", at: 1, seq: 40, files: ["attachments/2026-12-04/보고서-0f1e.pdf"] }],
      reactions: [],
      card_states: [],
      has_more: false,
      next_before: 40,
    }),
  );
  const page = await new PickleClient({ accessToken: "t", fetch }).getHistoryPage("room", { beforeSeq: 41 });
  expect(page.messages[0]!.files).toEqual(["attachments/2026-12-04/보고서-0f1e.pdf"]);
});
