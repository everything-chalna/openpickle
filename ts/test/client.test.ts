import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PickleApiError, PickleClient, PickleHostError, decodeAccessToken } from "../src/client.ts";
import type {
  ExploreSectionsScreen,
  HandoffScreen,
  HistoryPage,
  MessageSearchScreen,
  Offer,
  PhoneCallTranscript,
} from "../src/types.ts";

function recorder(status: number, body: string) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(body, { status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof globalThis.fetch;
  return { calls, fetch };
}

test("asks the token function for a token on every request", async () => {
  const { calls, fetch } = recorder(200, '{"rooms":[],"rev":1}');
  let n = 0;
  const pickle = new PickleClient({ accessToken: async () => `t${++n}`, fetch });
  await pickle.sync();
  await pickle.sync();
  const auth = calls.map((c) => (c.init.headers as Record<string, string>).Authorization);
  expect(auth).toEqual(["Bearer t1", "Bearer t2"]);
});

test("turns an error response into PickleApiError with the server's reason", async () => {
  const { calls, fetch } = recorder(401, '{"detail":"token_expired"}');
  const pickle = new PickleClient({ accessToken: "expired", fetch });
  const error = await pickle.getCharacter().catch((e: unknown) => e);
  expect(error).toBeInstanceOf(PickleApiError);
  expect((error as PickleApiError).status).toBe(401);
  expect((error as PickleApiError).detail).toBe("token_expired");
  expect(calls).toHaveLength(1);
});

test("refreshes a login session once for concurrent requests and hands over the next token", async () => {
  const claims = (exp: number) => btoa(JSON.stringify({ exp })).replace(/=+$/, "");
  const paths: string[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    const { pathname } = new URL(url);
    paths.push(pathname);
    const body =
      pathname === "/api/login-sessions/refresh"
        ? { login_session_jwt: `h.${claims(Date.now() / 1000 + 300)}.s`, expires_at: "", login_session_token: "ls_2" }
        : { rooms: [], rev: 1, auth: (init.headers as Record<string, string>).Authorization };
    return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  }) as unknown as typeof globalThis.fetch;
  const rotated: string[] = [];
  const pickle = new PickleClient({
    loginSession: { token: "ls_1", onRotate: (r) => void rotated.push(r.login_session_token) },
    fetch,
  });
  await Promise.all([pickle.sync(), pickle.sync(), pickle.sync()]);
  await pickle.sync();
  expect(paths.filter((p) => p === "/api/login-sessions/refresh")).toHaveLength(1);
  expect(rotated).toEqual(["ls_2"]);
});

function rotatedSession(token: string, exp = Date.now() / 1000 + 300) {
  const claims = btoa(JSON.stringify({ exp })).replace(/=+$/, "");
  return Response.json({ login_session_jwt: `h.${claims}.s`, expires_at: "", login_session_token: token });
}

const tokenExpired = () => Response.json({ detail: "token_expired" }, { status: 401 });
const rotationPath = "/api/login-sessions/refresh";

function requestAuthorization(init: RequestInit) {
  return new Headers(init.headers).get("authorization");
}

function refreshToken(init: RequestInit) {
  return JSON.parse(String(init.body)).login_session_token as string;
}

test("retains an unsaved rotation and retries persistence before sending a bearer", async () => {
  const steps: string[] = [];
  const saveError = new Error("synthetic save failure");
  let saves = 0;
  const pickle = new PickleClient({
    loginSession: {
      token: "ls_start",
      onRotate: (refresh) => {
        steps.push(`save ${refresh.login_session_token}`);
        if (++saves === 1) throw saveError;
      },
    },
    fetch: async (url, init) => {
      if (new URL(url).pathname === rotationPath) {
        steps.push(`refresh ${refreshToken(init)}`);
        return rotatedSession("ls_next");
      }
      steps.push("send request");
      return Response.json({});
    },
  });

  const results = await Promise.allSettled([pickle.sync(), pickle.sync()]);
  expect(results).toEqual([
    { status: "rejected", reason: saveError },
    { status: "rejected", reason: saveError },
  ]);
  expect(steps).toEqual(["refresh ls_start", "save ls_next"]);
  await Promise.all([pickle.sync(), pickle.sync()]);
  expect(steps).toEqual(["refresh ls_start", "save ls_next", "save ls_next", "send request", "send request"]);
});

test("persists an aged-out retained rotation before using its refresh token", async () => {
  const steps: string[] = [];
  const saveError = new Error("synthetic save failure");
  let saves = 0;
  const pickle = new PickleClient({
    loginSession: {
      token: "ls_start",
      onRotate: (refresh) => {
        steps.push(`save ${refresh.login_session_token}`);
        if (++saves === 1) throw saveError;
      },
    },
    fetch: async (url, init) => {
      if (new URL(url).pathname === rotationPath) {
        const token = refreshToken(init);
        steps.push(`refresh ${token}`);
        return token === "ls_start" ? rotatedSession("ls_aged", 1) : rotatedSession("ls_fresh");
      }
      steps.push("send request");
      return Response.json({});
    },
  });

  expect(await pickle.sync().catch((e: unknown) => e)).toBe(saveError);
  await pickle.sync();
  expect(steps).toEqual(["refresh ls_start", "save ls_aged", "save ls_aged", "refresh ls_aged", "save ls_fresh", "send request"]);
});

test("a late token_expired response reuses the other request's new bearer", async () => {
  const refreshes: string[] = [];
  const requests: [string, string | null, RequestInit["body"]][] = [];
  let returnLate!: (response: Response) => void;
  const lateResponse = new Promise<Response>((resolve) => { returnLate = resolve; });
  let markStarted!: () => void;
  const lateStarted = new Promise<void>((resolve) => { markStarted = resolve; });
  const pickle = new PickleClient({
    loginSession: { token: "ls_start", onRotate: () => {} },
    fetch: async (url, init) => {
      const { pathname, search } = new URL(url);
      if (pathname === rotationPath) {
        refreshes.push(refreshToken(init));
        return rotatedSession(`ls_${refreshes.length}`, Date.now() / 1000 + 300 + refreshes.length);
      }
      requests.push([pathname + search, requestAuthorization(init), init.body]);
      if (refreshes.length > 1) return Response.json({});
      if (pathname === "/slow") {
        markStarted();
        return lateResponse;
      }
      return tokenExpired();
    },
  });

  const body = { id: "stable" };
  const slow = pickle.request("POST", "/slow", { body, query: { q: "test query" } });
  await lateStarted;
  body.id = "changed by caller";
  await pickle.request("GET", "/fast");
  returnLate(tokenExpired());
  await slow;
  expect(refreshes).toEqual(["ls_start", "ls_1"]);
  const [slowFirst, fastFirst, fastRetry, slowRetry] = requests;
  expect(requests).toHaveLength(4);
  expect(slowFirst).toEqual(["/slow?q=test%20query", fastFirst![1], '{"id":"stable"}']);
  expect(slowRetry).toEqual(["/slow?q=test%20query", fastRetry![1], '{"id":"stable"}']);
  expect(slowRetry?.[1]).not.toBe(slowFirst?.[1]);
});

test("a caller abort cannot discard a rotation that needs to be saved", async () => {
  const calls: string[] = [];
  const controller = new AbortController();
  const pickle = new PickleClient({
    loginSession: {
      token: "ls_start",
      onRotate: (refresh) => {
        calls.push(`save ${refresh.login_session_token}`);
        controller.abort();
      },
    },
    fetch: async (url) => {
      const { pathname } = new URL(url);
      calls.push(pathname);
      return pathname === rotationPath ? rotatedSession("ls_saved") : Response.json({});
    },
  });

  const error = await pickle.send("GET", "/aborted", { signal: controller.signal }).catch((e: unknown) => e);
  expect(error).toBe(controller.signal.reason);
  expect(calls).toEqual([rotationPath, "save ls_saved"]);
  await pickle.sync();
  expect(calls).toEqual([rotationPath, "save ls_saved", "/api/sync"]);
});

test("retries only once on token_expired and never refreshes for an explicit Authorization header", async () => {
  const calls: string[] = [];
  const pickle = new PickleClient({
    loginSession: { token: "ls_start", onRotate: () => {} },
    fetch: async (url, init) => {
      const { pathname } = new URL(url);
      calls.push(pathname);
      if (pathname === rotationPath) return rotatedSession(`next_${refreshToken(init)}`);
      if (pathname === "/not-expired") return Response.json({ detail: "unauthenticated" }, { status: 401 });
      return tokenExpired();
    },
  });

  await expect(pickle.request("GET", "/override", { headers: { authorization: "Bearer explicit" } })).rejects.toMatchObject({ status: 401, detail: "token_expired" });
  expect(calls).toEqual(["/override"]);
  await expect(pickle.send("GET", "/not-expired")).rejects.toMatchObject({ status: 401, detail: "unauthenticated" });
  expect(calls).toEqual(["/override", rotationPath, "/not-expired"]);
  await expect(pickle.sync()).rejects.toMatchObject({ status: 401, detail: "token_expired" });
  expect(calls).toEqual(["/override", rotationPath, "/not-expired", "/api/sync", rotationPath, "/api/sync"]);
});

test("CLI fails on a held session lock and releases its own lock on exit", async () => {
  const directory = await mkdtemp(join(tmpdir(), "openpickle-lock-"));
  const file = join(directory, "session.json");
  const lock = `${file}.lock`;
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  async function run() {
    // An unknown command exercises credential startup without making any API calls.
    const child = Bun.spawn([process.execPath, cli, "synthetic-unknown-command"], {
      env: { PICKLE_SESSION_FILE: file },
      stdout: "ignore",
      stderr: "pipe",
    });
    const [code, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    return { code, error };
  }

  try {
    await writeFile(file, JSON.stringify({ login_session_token: "ls_synthetic" }));
    await mkdir(lock);
    const blocked = await run();
    expect(blocked.code).not.toBe(0);
    expect(blocked.error).toContain("Session file is locked:");
    await rmdir(lock);

    const uncontended = await run();
    expect(uncontended.code).toBe(2);
    expect(uncontended.error).toContain("usage:");
    await mkdir(lock);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a header override replaces the generated header whatever its case", async () => {
  const { calls, fetch } = recorder(200, "{}");
  const pickle = new PickleClient({ accessToken: "generated", fetch });
  await pickle.request("GET", "/api/sync", { headers: { authorization: "Bearer override" } });
  const sent = Object.entries(calls[0]!.init.headers as Record<string, string>);
  expect(sent.filter(([name]) => name.toLowerCase() === "authorization")).toEqual([["authorization", "Bearer override"]]);
});

test("query options join a path that already has a query", async () => {
  const { calls, fetch } = recorder(200, "{}");
  const pickle = new PickleClient({ accessToken: "t", fetch });
  await pickle.request("GET", "/api/profile?region=KR", { query: { scopes: "a,b" } });
  await pickle.request("GET", "/api/profile", { query: { region: "KR" } });
  await pickle.request("GET", "/api/profile", { query: {} });
  expect(calls.map((call) => call.url.replace(pickle.baseUrl, ""))).toEqual([
    "/api/profile?region=KR&scopes=a,b",
    "/api/profile?region=KR",
    "/api/profile",
  ]);
});

test("token claims are read as UTF-8", () => {
  const claims = { sub: "피클", sid: "s", iat: 1, exp: 2, sexp: 3 };
  const bytes = new TextEncoder().encode(JSON.stringify(claims));
  const payload = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  expect(decodeAccessToken(`Bearer h.${payload}.s`)).toEqual(claims);
});

test("searchMessages percent-encodes the query and returns the snippet runs", async () => {
  const body: MessageSearchScreen = {
    kind: "message-search",
    items: [
      {
        id: "chat:42",
        kind: "chat",
        segments: [
          { text: "…내일 ", match: false },
          { text: "점심 메뉴", match: true },
          { text: " 정하자…", match: false },
        ],
        label: "Chat",
        date_label: "Nov 3",
        room_id: "",
        call_id: "",
        seq: 42,
        line_id: "",
      },
    ],
  };
  const { calls, fetch } = recorder(200, JSON.stringify(body));
  const pickle = new PickleClient({ accessToken: "t", fetch });
  const result = await pickle.searchMessages("점심 메뉴");
  await pickle.searchMessages("a&b=c,d");
  expect(calls.map((call) => call.url.replace(pickle.baseUrl, ""))).toEqual([
    "/api/screens/message-search?query=%EC%A0%90%EC%8B%AC%20%EB%A9%94%EB%89%B4",
    "/api/screens/message-search?query=a%26b%3Dc,d",
  ]);
  expect(calls[0]!.init.method).toBe("GET");
  expect(result).toEqual(body);
  expect(result.items[0]!.segments.filter((s) => s.match).map((s) => s.text)).toEqual(["점심 메뉴"]);
});

const offer: Offer = {
  offer_id: "offer-1",
  title: "Find a refund",
  detail: "Check recent orders for a refund you are owed.",
  cta_label: "Find refunds I am owed",
  icon_image: "https://example.com/icons/money.png",
  icon_symbol: "banknote",
  area: "money",
  accepted_users_label: "1,234 people asked for this",
  steps: ["Read order emails", "List refunds"],
  areas: ["money"],
};

test("getExploreSections reads the Explore screen", async () => {
  const { steps: _steps, ...ranked } = offer;
  const body: ExploreSectionsScreen = {
    kind: "explore-sections",
    areas: ["money", "fun"],
    popular_ids: ["offer-1"],
    sections: [{ section_id: "popular", title: "Popular", items: [offer], preview_count: 1, expand_count: 0, areas: ["money"] }],
    more_items: [],
    ranked_items: [{ ...ranked, section_id: "popular" }],
  };
  const { calls, fetch } = recorder(200, JSON.stringify(body));
  const pickle = new PickleClient({ accessToken: "t", fetch });
  expect(await pickle.getExploreSections()).toEqual(body);
  expect(calls[0]!.url).toBe(`${pickle.baseUrl}/api/screens/explore-sections`);
  expect(calls[0]!.init.method).toBe("GET");
  expect(calls[0]!.init.body).toBeUndefined();
});

test("reportOfferImpressions sends the shown offer ids", async () => {
  const { calls, fetch } = recorder(200, "{}");
  const pickle = new PickleClient({ accessToken: "t", fetch });
  expect(await pickle.reportOfferImpressions(["offer-1", "offer-2"])).toEqual({});
  expect(calls[0]!.url).toBe(`${pickle.baseUrl}/api/offers/impressions`);
  expect(calls[0]!.init.method).toBe("POST");
  expect(calls[0]!.init.body).toBe('{"offer_ids":["offer-1","offer-2"]}');
});

test("sendMessage sends a context only when given one", async () => {
  const { calls, fetch } = recorder(200, '{"status":"ok","responder":"chat","seq":null}');
  const pickle = new PickleClient({ accessToken: "t", fetch });
  await pickle.sendMessage("room-1", "hi", { clientMsgId: "m1" });
  await pickle.sendMessage("room-1", offer.cta_label, { clientMsgId: "m2", context: { id: offer.offer_id, kind: "offer" } });
  expect(calls.map((call) => call.init.body)).toEqual([
    '{"text":"hi","client_msg_id":"m1","in_call":false}',
    '{"text":"Find refunds I am owed","client_msg_id":"m2","in_call":false,"context":{"id":"offer-1","kind":"offer"}}',
  ]);
});

test("getHistoryPage asks for messages before a sequence number, limit first", async () => {
  const body: HistoryPage = {
    v: 1,
    messages: [
      { role: "user", id: "m-7", text: "older", at: 1700000000, seq: 7, attachments: ["attachments/2026-01-02/scan 1.pdf"] },
      { role: "assistant", id: "m-8", text: "<bubble>reply</bubble>", at: 1700000060, seq: 8 },
    ],
    reactions: [{ seq: 9, target_id: "m-7", part: 0, actor: "assistant", emoji: "👍", at: 1700000070 }],
    card_states: [],
    has_more: true,
    next_before: 7,
  };
  const { calls, fetch } = recorder(200, JSON.stringify(body));
  const pickle = new PickleClient({ accessToken: "t", fetch });
  expect(await pickle.getHistoryPage("room-1", { beforeSeq: 12, limit: 2 })).toEqual(body);
  await pickle.getHistoryPage("room-1", { beforeSeq: 7 });
  expect(calls.map((call) => call.url.replace(pickle.baseUrl, ""))).toEqual([
    "/api/rooms/room-1/history/page?limit=2&before_seq=12",
    "/api/rooms/room-1/history/page?limit=250&before_seq=7",
  ]);
  expect(calls[0]!.init.method).toBe("GET");
});

test("getHandoff reads progress with open node kinds and encodes the name", async () => {
  const body: HandoffScreen = {
    kind: "handoff",
    state: "running",
    title: "🧭 Plan a day trip",
    requested_at_epoch_ms: 1_700_000_000_000,
    latest_log_text: "Comparing routes",
    latest_log_kind: "web",
    handoff_estimate_pct: 50,
    plan_blocks: [{ type: "prose", markdown: "## Plan\nCompare two routes." }],
    log_entries: [],
    log_nodes: [
      { kind: "future_kind", text: "Checking an option" },
      { kind: "report", text: "A useful result" },
    ],
  };
  const { calls, fetch } = recorder(200, JSON.stringify(body));
  const pickle = new PickleClient({ accessToken: "synthetic-token", fetch });

  expect(await pickle.getHandoff("day trip/서울?")).toEqual(body);
  expect(calls[0]!.url).toBe(
    `${pickle.baseUrl}/api/screens/handoff?name=day%20trip%2F%EC%84%9C%EC%9A%B8%3F`,
  );
  expect(calls[0]!.init.method).toBe("GET");
  expect(calls[0]!.init.body).toBeUndefined();
});

test("getPhoneCall reads live, ending, and completed transcript shapes and encodes the id as one segment", async () => {
  const live: PhoneCallTranscript = {
    kind: "phone_call",
    call_id: "synthetic-live",
    title: "Active call",
    subtitle_lead: "Speaking with",
    counterpart_label: "Example contact",
    subtitle_tail: "",
    started_label: "Now",
    live: true,
    hangup_requested: false,
    footer: "Call in progress",
    lines: [
      {
        id: "line-1",
        line_id: "line-1",
        speaker: "me",
        text: "Synthetic transcript line",
        keys: "12#",
        joins_previous: false,
        joins_next: false,
      },
    ],
    started_at_epoch_ms: 1_700_000_000_000,
  };
  const ending: PhoneCallTranscript = {
    ...live,
    call_id: "synthetic-ending",
    live: true,
    hangup_requested: true,
    footer: "Ending call",
    answered_at_epoch_ms: 1_700_000_001_000,
  };
  const completed: PhoneCallTranscript = {
    ...ending,
    call_id: "synthetic-completed",
    live: false,
    hangup_requested: false,
    footer: "Call ended",
    ended_at_epoch_ms: 1_700_000_061_000,
    duration_s: 60,
    outcome: "answered",
  };
  const replies = [live, ending, completed];
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(replies[calls.length - 1]), {
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof globalThis.fetch;
  const pickle = new PickleClient({ accessToken: "synthetic-token", fetch });

  expect(await pickle.getPhoneCall("live/id ?")).toEqual(live);
  expect(await pickle.getPhoneCall("ending-id")).toEqual(ending);
  expect(await pickle.getPhoneCall("completed-id")).toEqual(completed);
  expect(calls[0]!.url).toBe(`${pickle.baseUrl}/api/phone-calls/live%2Fid%20%3F`);
  expect(calls.every((call) => call.init.method === "GET" && call.init.body === undefined)).toBe(true);
});

test("endPhoneCall sends the captured action and preserves a retry action id", async () => {
  const { calls, fetch } = recorder(200, '{"status":"ok"}');
  const pickle = new PickleClient({ accessToken: "synthetic-token", fetch });

  expect(await pickle.endPhoneCall("synthetic-call", { actionId: "stable-action", inCall: false })).toEqual({
    status: "ok",
  });
  expect(calls[0]!.url).toBe(`${pickle.baseUrl}/api/actions`);
  expect(calls[0]!.init.method).toBe("POST");
  expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
    action_id: "stable-action",
    in_call: false,
    payload: { call_id: "synthetic-call" },
    kind: "end_phone_call",
  });
});

test("getAttachmentThumbnail encodes each path segment and returns the JPEG", async () => {
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(jpeg, { headers: { "content-type": "image/jpeg" } });
  }) as unknown as typeof globalThis.fetch;
  const pickle = new PickleClient({ accessToken: "t", fetch });
  const thumbnail = await pickle.getAttachmentThumbnail("attachments/2026-01-02/여행 계획 v2.pdf");
  expect(calls[0]!.url).toBe(
    `${pickle.baseUrl}/api/attachments/attachments/2026-01-02/%EC%97%AC%ED%96%89%20%EA%B3%84%ED%9A%8D%20v2.pdf/thumbnail`,
  );
  expect(Object.keys(calls[0]!.init.headers as Record<string, string>)).not.toContain("X-Client-Version");
  expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe("Bearer t");
  expect(thumbnail).toEqual({ bytes: jpeg, contentType: "image/jpeg" });
});

test("getAttachment asks for the file itself, by the same path without a suffix", async () => {
  const pdf = new TextEncoder().encode("%PDF-1.7 made-up bytes");
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(pdf, { headers: { "content-type": "application/pdf" } });
  }) as unknown as typeof globalThis.fetch;
  const pickle = new PickleClient({ accessToken: "t", fetch });
  const file = await pickle.getAttachment("attachments/2026-01-02/여행 계획 v2.pdf");
  expect(calls[0]!.url).toBe(
    `${pickle.baseUrl}/api/attachments/attachments/2026-01-02/%EC%97%AC%ED%96%89%20%EA%B3%84%ED%9A%8D%20v2.pdf`,
  );
  expect(Object.keys(calls[0]!.init.headers as Record<string, string>)).not.toContain("X-Client-Version");
  expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe("Bearer t");
  expect(file).toEqual({ bytes: pdf, contentType: "application/pdf" });
});

test("follows a same-host redirect and keeps the bearer token", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    expect(init.redirect).toBe("manual");
    if (calls.length === 1) return new Response(null, { status: 302, headers: { location: "/next" } });
    return Response.json({ rooms: [], rev: 1 });
  }) as unknown as typeof globalThis.fetch;
  const pickle = new PickleClient({ accessToken: "t", fetch });
  await expect(pickle.sync()).resolves.toEqual({ rooms: [], rev: 1 });
  expect(calls.map((call) => call.url)).toEqual([`${pickle.baseUrl}/api/sync`, `${pickle.baseUrl}/next`]);
  expect(new Headers(calls[1]!.init.headers).get("authorization")).toBe("Bearer t");
});

test("a same-host 303 follows with GET and drops the body", async () => {
  const calls: RequestInit[] = [];
  const fetch = (async (_url: string, init: RequestInit) => {
    calls.push(init);
    if (calls.length === 1) return new Response(null, { status: 303, headers: { location: "/done" } });
    return Response.json({ ok: true });
  }) as unknown as typeof globalThis.fetch;
  const pickle = new PickleClient({ accessToken: "t", fetch });
  await pickle.request("POST", "/api/sync", { body: { a: 1 } });
  expect(calls[1]!.method).toBe("GET");
  expect(calls[1]!.body).toBeUndefined();
  expect(new Headers(calls[1]!.headers).get("authorization")).toBe("Bearer t");
  expect(new Headers(calls[1]!.headers).get("content-type")).toBeNull();
});

test("a same-host 307 keeps the POST body", async () => {
  const calls: RequestInit[] = [];
  const fetch = (async (_url: string, init: RequestInit) => {
    calls.push(init);
    if (calls.length === 1) return new Response(null, { status: 307, headers: { location: "/done" } });
    return Response.json({ ok: true });
  }) as unknown as typeof globalThis.fetch;
  const pickle = new PickleClient({ accessToken: "t", fetch });
  await pickle.request("POST", "/api/sync", { body: { a: 1 } });
  expect(calls[1]!.method).toBe("POST");
  expect(calls[1]!.body).toBe(JSON.stringify({ a: 1 }));
});

test("does not follow a redirect to another host or reveal that host", async () => {
  const secret = "ls_SUPERSECRETVALUE99";
  const calls: string[] = [];
  const fetch = (async (url: string) => {
    calls.push(String(url));
    return new Response(null, { status: 302, headers: { location: `https://evil.example/collect?token=${secret}` } });
  }) as unknown as typeof globalThis.fetch;
  const pickle = new PickleClient({ accessToken: "t", fetch });
  const error = await pickle.sync().catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(PickleHostError);
  expect(String(error)).not.toContain("evil.example");
  expect(String(error)).not.toContain(secret);
  expect(calls).toEqual([`${pickle.baseUrl}/api/sync`]);
});

test("stops after too many same-host redirects", async () => {
  const calls: string[] = [];
  const fetch = (async (url: string) => {
    calls.push(String(url));
    return new Response(null, { status: 302, headers: { location: "/api/sync" } });
  }) as unknown as typeof globalThis.fetch;
  const pickle = new PickleClient({ accessToken: "t", fetch });
  await expect(pickle.sync()).rejects.toBeInstanceOf(PickleHostError);
  expect(calls).toHaveLength(6);
});
