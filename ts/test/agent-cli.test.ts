import { expect, test } from "bun:test";
import { link, lstat, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runCli, type RunCliOptions } from "../src/cli.ts";
import { DEFAULT_RECONNECT_DELAY_MS, DEFAULT_WAIT_SECONDS, MAX_RECONNECT_DELAY_MS } from "../src/cli-stream.ts";
import { plainBubbles, redact } from "../src/cli-support.ts";

const JWT = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.c2lnbmF0dXJl";
const SESSION = "ls_SUPERSECRETVALUE99";

function syncBody() {
  return { rooms: [{ room_id: "room-1", kind: "dm", last_seq: 4 }], rev: 1 };
}

function userEvent(id: string) {
  return {
    v: 1,
    kind: "user",
    role: "user",
    id,
    text: "hello",
    at: 1_700_000_000,
    seq: 5,
    channel: "chat",
    prev_seq: 4,
  };
}

function assistantEvent(overrides: Record<string, unknown> = {}) {
  return {
    v: 1,
    kind: "assistant",
    role: "assistant",
    id: "reply-1",
    text: "<bubble>hi there</bubble>",
    at: 1_700_000_002,
    seq: 6,
    channel: "chat",
    parts: [0],
    prev_seq: 5,
    ...overrides,
  };
}

function historyDelta(clientMsgId: string, text = "<bubble>from history</bubble>") {
  return {
    v: 1,
    items: [
      { role: "user", id: clientMsgId, text: "hello", at: 1_700_000_000, seq: 5 },
      {
        role: "assistant",
        id: "reply-1",
        text,
        at: 1_700_000_002,
        seq: 6,
        reply_to: { target_id: clientMsgId, part: 0, text: "hello", role: "user" },
      },
    ],
    reactions: [],
    card_states: [],
    next_after: 6,
    has_more: false,
    head_seq: 6,
    log_epoch: "e",
    projection_version: 1,
    read_seq: 4,
  };
}

function emptyDelta() {
  return {
    v: 1,
    items: [],
    reactions: [],
    card_states: [],
    next_after: 4,
    has_more: false,
    head_seq: 4,
    log_epoch: "e",
    projection_version: 1,
    read_seq: 4,
  };
}

function frame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function sse(frames: string[], hold: boolean): Response {
  const encoder = new TextEncoder();
  let release = () => {};
  const closed = new Promise<void>((resolve) => {
    release = resolve;
  });
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const item of frames) controller.enqueue(encoder.encode(item));
      if (hold) await closed;
      try {
        controller.close();
      } catch {
        // The client already cancelled the stream.
      }
    },
    cancel() {
      release();
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

function serve(handler: (req: Request, url: URL) => Response | Promise<Response>) {
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      requests.push(`${req.method} ${url.pathname}`);
      return handler(req, url);
    },
  });
  return { origin: server.url.origin, requests, stop: () => void server.stop(true) };
}

async function run(argv: string[], origin: string, env: NodeJS.ProcessEnv, extra: Partial<RunCliOptions> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, {
    baseUrl: origin,
    env,
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    ...extra,
  });
  return { code, stdout: out.join(""), stderr: err.join("") };
}

test("redacts bearer tokens, JWTs, and login-session tokens", () => {
  const raw = `Authorization: Bearer ${JWT} session ${SESSION}`;
  const redacted = redact(raw);
  expect(redacted).not.toContain(JWT);
  expect(redacted).not.toContain(SESSION);
  expect(redacted).toContain("Bearer [redacted]");
  expect(redacted).toContain("ls_[redacted]");
  expect(redact(redacted)).toBe(redacted);
  expect(plainBubbles("<bubble>a</bubble><bubble>b</bubble>")).toBe("a\nb");
  expect(plainBubbles("plain")).toBe("plain");
  expect(DEFAULT_WAIT_SECONDS).toBe(120);
  expect(DEFAULT_RECONNECT_DELAY_MS).toBe(500);
  expect(MAX_RECONNECT_DELAY_MS).toBe(30_000);
});

test("the CLI source has no host bypass and no system installer", async () => {
  for (const name of ["cli.ts", "cli-stream.ts", "cli-support.ts", "client.ts"]) {
    const text = await Bun.file(new URL(`../src/${name}`, import.meta.url)).text();
    expect(text).not.toContain("PICKLE_BASE_URL");
    expect(text).not.toContain("ALLOW_ANY");
    expect(text).not.toContain("launchctl");
    expect(text).not.toContain("LaunchAgents");
  }
});

test("send --wait prints the events reply and does not poll history", async () => {
  let clientMsgId = "";
  const fake = serve(async (req, url) => {
    if (url.pathname === "/api/sync") return Response.json(syncBody());
    if (url.pathname === "/api/rooms/room-1/messages" && req.method === "POST") {
      clientMsgId = ((await req.json()) as { client_msg_id: string }).client_msg_id;
      return Response.json({ status: "ok", responder: "chat", seq: null });
    }
    if (url.pathname === "/api/events") {
      return sse([frame("chat", userEvent(clientMsgId)), frame("chat", assistantEvent()), `: ${SESSION}\n\n`], true);
    }
    if (url.pathname.endsWith("/history/delta")) return Response.json(historyDelta(clientMsgId));
    return new Response("no", { status: 404 });
  });
  try {
    const result = await run(
      ["--json", "send", "--wait", "--timeout", "5", "room-1", "hello"],
      fake.origin,
      { PICKLE_TOKEN: JWT, PICKLE_BASE_URL: "http://127.0.0.1:1", PICKLE_ALLOW_ANY_HOST: "1" },
    );
    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout) as {
      ok: boolean;
      command: string;
      data: {
        status: string;
        room_id: string;
        waited_ms: number;
        sent: { client_msg_id: string; id: string; seq: number; text: string; at: number; at_iso: string };
        reply: { id: string; seq: number; role: string; text: string; raw_text: string; at: number; at_iso: string };
      };
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.command).toBe("send");
    expect(Object.keys(parsed.data)).toEqual(["status", "room_id", "waited_ms", "accepted", "sent", "reply"]);
    expect(parsed.data.status).toBe("replied");
    expect(parsed.data.room_id).toBe("room-1");
    expect(parsed.data.sent.client_msg_id).toBe(clientMsgId);
    expect(parsed.data.sent.id).toBe(clientMsgId);
    expect(parsed.data.sent.seq).toBe(5);
    expect(parsed.data.sent.text).toBe("hello");
    expect(parsed.data.sent.at).toBe(1_700_000_000);
    expect(parsed.data.sent.at_iso).toBe(new Date(1_700_000_000 * 1000).toISOString());
    expect(parsed.data.reply).toEqual({
      id: "reply-1",
      seq: 6,
      role: "assistant",
      text: "hi there",
      raw_text: "<bubble>hi there</bubble>",
      at: 1_700_000_002,
      at_iso: new Date(1_700_000_002 * 1000).toISOString(),
    });
    expect(result.stdout).not.toContain(JWT);
    expect(result.stderr).not.toContain(JWT);
    expect(result.stdout).not.toContain(SESSION);
    expect(result.stderr).not.toContain(SESSION);
    expect(fake.requests.some((line) => line.includes("history/delta"))).toBe(false);
    expect(fake.requests).toContain("GET /api/events");
  } finally {
    fake.stop();
  }
});

test("send --wait times out and then checks history once", async () => {
  const fake = serve(async (req, url) => {
    if (url.pathname === "/api/sync") return Response.json(syncBody());
    if (req.method === "POST") return Response.json({ status: "ok", responder: "chat", seq: null });
    if (url.pathname === "/api/events") return sse([`: ${SESSION}\n\n`], true);
    if (url.pathname.endsWith("/history/delta")) return Response.json(emptyDelta());
    return new Response("no", { status: 404 });
  });
  try {
    const started = Date.now();
    const result = await run(["--json", "send", "--wait", "--timeout", "1", "room-1", "hello"], fake.origin, {
      PICKLE_TOKEN: "t",
    });
    expect(result.code).toBe(4);
    expect(Date.now() - started).toBeLessThan(5_000);
    const parsed = JSON.parse(result.stderr) as { ok: boolean; command: string; error: { code: string; message: string } };
    expect(parsed.ok).toBe(false);
    expect(parsed.command).toBe("send");
    expect(parsed.error.code).toBe("timeout");
    expect(parsed.error.message).toContain("1s");
    expect(fake.requests.filter((line) => line.includes("history/delta"))).toHaveLength(1);
    expect(result.stderr).not.toContain(SESSION);
    expect(result.stdout).toBe("");
  } finally {
    fake.stop();
  }
}, 10_000);

test("send --wait reads history when the events stream ends first", async () => {
  let clientMsgId = "";
  const fake = serve(async (req, url) => {
    if (url.pathname === "/api/sync") return Response.json(syncBody());
    if (req.method === "POST" && url.pathname.endsWith("/messages")) {
      clientMsgId = ((await req.json()) as { client_msg_id: string }).client_msg_id;
      return Response.json({ status: "ok", responder: "chat", seq: null });
    }
    if (url.pathname === "/api/events") return new Response("", { headers: { "content-type": "text/event-stream" } });
    if (url.pathname.endsWith("/history/delta")) return Response.json(historyDelta(clientMsgId));
    return new Response("no", { status: 404 });
  });
  try {
    const result = await run(["send", "--wait", "--timeout", "5", "room-1", "hello"], fake.origin, { PICKLE_TOKEN: "t" });
    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout) as { status: string; ok?: boolean; reply: { text: string } };
    expect(parsed.ok).toBeUndefined();
    expect(parsed.status).toBe("replied");
    expect(parsed.reply.text).toBe("from history");
    expect(fake.requests.some((line) => line.includes("history/delta"))).toBe(true);
  } finally {
    fake.stop();
  }
});

test("send reports auth failures as JSON without the token", async () => {
  const fake = serve(async (req, url) => {
    if (url.pathname === "/api/sync") return Response.json(syncBody());
    const header = req.headers.get("authorization") ?? "";
    return Response.json({ detail: `${header} ${SESSION}` }, { status: 401 });
  });
  try {
    const result = await run(["--json", "send", "--wait", "--timeout", "5", "room-1", "hello"], fake.origin, {
      PICKLE_TOKEN: JWT,
    });
    expect(result.code).toBe(3);
    const parsed = JSON.parse(result.stderr) as { error: { code: string; status: number; message: string } };
    expect(parsed.error.code).toBe("auth");
    expect(parsed.error.status).toBe(401);
    expect(result.stderr).not.toContain(JWT);
    expect(result.stderr).not.toContain(SESSION);
    expect(result.stderr).not.toContain("eyJ");
    expect(result.stdout).not.toContain(JWT);
    expect(fake.requests.some((line) => line === "GET /api/events")).toBe(false);
  } finally {
    fake.stop();
  }
});

test("watch filters --since and events prints the same objects", async () => {
  const frames = [
    frame("sync", { v: 1, rev: 2 }),
    frame("chat", assistantEvent({ id: "old", seq: 4, prev_seq: 3, at: 1_000 })),
    frame("chat", assistantEvent()),
  ];
  const fake = serve((_req, url) => {
    if (url.pathname === "/api/events") return sse(frames, true);
    return new Response("no", { status: 404 });
  });
  try {
    const controller = new AbortController();
    let buffer = "";
    const pending = runCli(["watch", "--since", "5"], {
      baseUrl: fake.origin,
      env: { PICKLE_TOKEN: "t" },
      signal: controller.signal,
      stdout: (text) => {
        buffer += text;
        if (buffer.trim().split("\n").length >= 2) controller.abort();
      },
      stderr: () => {},
    });
    const code = await Promise.race([
      pending,
      new Promise<number>((_, reject) => setTimeout(() => reject(new Error(`stuck after: ${buffer}`)), 3_000)),
    ]);
    expect(code).toBe(0);
    const objects = buffer
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { event: string; data: { seq?: number } });
    expect(objects.map((item) => item.event)).toEqual(["sync", "chat"]);
    expect(objects[1]?.data.seq).toBe(6);

    const one = async (command: string) => {
      const stop = new AbortController();
      let output = "";
      const exit = await runCli([command], {
        baseUrl: fake.origin,
        env: { PICKLE_TOKEN: "t" },
        signal: stop.signal,
        stdout: (text) => {
          output += text;
          stop.abort();
        },
        stderr: () => {},
      });
      expect(exit).toBe(0);
      return output.trim();
    };
    expect(await one("watch")).toBe(await one("events"));
  } finally {
    fake.stop();
  }
});

test("events reconnects after a transient close and a 503", async () => {
  let hits = 0;
  const fake = serve((_req, url) => {
    if (url.pathname !== "/api/events") return new Response("no", { status: 404 });
    hits += 1;
    if (hits === 1) return Response.json({ detail: "unavailable" }, { status: 503 });
    if (hits === 2) return new Response("", { headers: { "content-type": "text/event-stream" } });
    return sse([frame("sync", { v: 1, rev: 9 })], true);
  });
  try {
    const controller = new AbortController();
    let output = "";
    const code = await Promise.race([
      runCli(["events", "--json"], {
        baseUrl: fake.origin,
        env: { PICKLE_TOKEN: "t" },
        signal: controller.signal,
        reconnectDelayMs: 20,
        stdout: (text) => {
          output += text;
          controller.abort();
        },
        stderr: () => {},
      }),
      new Promise<number>((_, reject) => setTimeout(() => reject(new Error("reconnect did not deliver")), 3_000)),
    ]);
    expect(code).toBe(0);
    expect(hits).toBeGreaterThanOrEqual(3);
    expect(JSON.parse(output.trim())).toEqual({ ok: true, command: "events", data: { event: "sync", data: { v: 1, rev: 9 } } });
  } finally {
    fake.stop();
  }
});

test("watch exits 3 on auth and does not reconnect", async () => {
  let hits = 0;
  const fake = serve((req) => {
    hits += 1;
    const header = req.headers.get("authorization") ?? "";
    return Response.json({ detail: `${header} ${SESSION}` }, { status: 401 });
  });
  try {
    const result = await run(["watch", "--json"], fake.origin, { PICKLE_TOKEN: JWT });
    expect(result.code).toBe(3);
    expect(hits).toBe(1);
    const parsed = JSON.parse(result.stderr) as { error: { code: string } };
    expect(parsed.error.code).toBe("auth");
    expect(result.stderr).not.toContain(SESSION);
    expect(result.stderr).not.toContain(JWT);
    expect(result.stderr).not.toContain("eyJ");
  } finally {
    fake.stop();
  }
});

test("sync follows a same-host redirect and rejects a different host", async () => {
  let otherHits = 0;
  const other = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      otherHits += 1;
      return new Response("stolen");
    },
  });
  const same = serve((_req, url) => {
    if (url.pathname === "/api/sync") return new Response(null, { status: 302, headers: { location: "/next" } });
    if (url.pathname === "/next") return Response.json({ rooms: [], rev: 1 });
    return new Response("no", { status: 404 });
  });
  const blocked = serve(
    () => new Response(null, { status: 302, headers: { location: `${other.url.origin}/steal?token=${SESSION}` } }),
  );
  try {
    const ok = await run(["--json", "sync"], same.origin, { PICKLE_TOKEN: JWT });
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.stdout)).toEqual({ ok: true, command: "sync", data: { rooms: [], rev: 1 } });
    expect(ok.stderr).not.toContain(JWT);
    expect(same.requests).toEqual(["GET /api/sync", "GET /next"]);

    const bad = await run(["--json", "sync"], blocked.origin, { PICKLE_TOKEN: JWT });
    expect(bad.code).toBe(5);
    expect(otherHits).toBe(0);
    const parsed = JSON.parse(bad.stderr) as { error: { code: string; message: string } };
    expect(parsed.error.code).toBe("network");
    expect(bad.stderr).not.toContain(SESSION);
    expect(bad.stderr).not.toContain("steal");
    expect(bad.stderr).not.toContain(JWT);
    expect(bad.stderr).not.toContain(String(other.port));
  } finally {
    same.stop();
    blocked.stop();
    other.stop(true);
  }
});

test("a login session still rotates into a private file", async () => {
  const directory = await mkdtemp(join(tmpdir(), "openpickle-agent-"));
  const file = join(directory, "session.json");
  const next = "ls_ROTATEDSECRET99";
  const previous = "ls_ORIGINALSECRET99";
  await writeFile(file, JSON.stringify({ login_session_token: previous }), { mode: 0o600 });
  const access = accessJwt();
  let clientMsgId = "";
  const authorizations: string[] = [];
  const fake = serve(async (req, url) => {
    const authorization = req.headers.get("authorization");
    if (authorization) authorizations.push(authorization);
    if (url.pathname === "/api/login-sessions/refresh") {
      const body = (await req.json()) as { login_session_token: string };
      expect(body.login_session_token).toBe(previous);
      return Response.json({ login_session_jwt: access, expires_at: "2026-11-27T00:00:00Z", login_session_token: next });
    }
    if (url.pathname === "/api/sync") return Response.json(syncBody());
    if (req.method === "POST" && url.pathname.endsWith("/messages")) {
      clientMsgId = ((await req.json()) as { client_msg_id: string }).client_msg_id;
      return Response.json({ status: "ok", responder: "chat", seq: null });
    }
    if (url.pathname === "/api/events") return sse([frame("chat", userEvent(clientMsgId)), frame("chat", assistantEvent())], true);
    return new Response("no", { status: 404 });
  });
  try {
    const result = await run(["--json", "send", "--wait", "--timeout", "5", "room-1", "hello"], fake.origin, {
      PICKLE_SESSION_FILE: file,
    });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).data.status).toBe("replied");
    expect(result.stdout).not.toContain(previous);
    expect(result.stdout).not.toContain(next);
    expect(result.stderr).not.toContain(previous);
    expect(result.stderr).not.toContain(next);
    expect(authorizations.every((value) => value === `Bearer ${access}`)).toBe(true);
    expect(JSON.parse(await Bun.file(file).text())).toEqual({
      login_session_token: next,
      expires_at: "2026-11-27T00:00:00Z",
    });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    await expect(lstat(`${file}.lock`)).rejects.toThrow();
  } finally {
    fake.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a symlinked or hard-linked session file is rejected without printing the token", async () => {
  const directory = await mkdtemp(join(tmpdir(), "openpickle-link-"));
  const file = join(directory, "session.json");
  const linked = join(directory, "hard.json");
  const viaSymlink = join(directory, "sym.json");
  await writeFile(file, JSON.stringify({ login_session_token: SESSION }), { mode: 0o600 });
  await link(file, linked);
  await symlink(file, viaSymlink);
  const err: string[] = [];
  try {
    const hard = await runCli(["sync"], {
      env: { PICKLE_SESSION_FILE: linked },
      stderr: (text) => err.push(text),
      stdout: () => {},
    });
    expect(hard).toBe(2);
    const soft = await runCli(["sync"], {
      env: { PICKLE_SESSION_FILE: viaSymlink },
      stderr: (text) => err.push(text),
      stdout: () => {},
    });
    expect(soft).toBe(2);
    const text = err.join("");
    expect(text).toContain("hard links");
    expect(text).toContain("symlinks");
    expect(text).not.toContain(SESSION);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("--json usage errors are one JSON object on stderr", async () => {
  const err: string[] = [];
  const code = await runCli(["--json", "send", "room"], {
    env: { PICKLE_TOKEN: "t" },
    stderr: (text) => err.push(text),
    stdout: () => {},
  });
  expect(code).toBe(2);
  const parsed = JSON.parse(err.join("")) as { ok: boolean; command: string; error: { code: string } };
  expect(parsed).toMatchObject({ ok: false, command: "send", error: { code: "usage" } });

  const missing: string[] = [];
  const missingCode = await runCli(["--json", "sync"], { env: {}, stderr: (text) => missing.push(text), stdout: () => {} });
  expect(missingCode).toBe(2);
  expect(JSON.parse(missing.join("")).error.code).toBe("usage");
});

test("watch stops on SIGINT", async () => {
  const fake = serve((_req, url) => {
    if (url.pathname === "/api/events") return sse([frame("sync", { v: 1, rev: 1 })], true);
    return new Response("no", { status: 404 });
  });
  const helper = fileURLToPath(new URL("./cli-spawn.ts", import.meta.url));
  const child = Bun.spawn([process.execPath, helper, fake.origin, "watch"], {
    env: { PICKLE_TOKEN: "synthetic-token" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const reader = child.stdout.getReader();
  try {
    const first = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("no watch output")), 3_000)),
    ]);
    expect(new TextDecoder().decode(first.value)).toContain("sync");
    child.kill("SIGINT");
    const code = await child.exited;
    const stderr = await new Response(child.stderr).text();
    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(stderr).not.toContain("synthetic-token");
  } finally {
    child.kill();
    reader.releaseLock();
    fake.stop();
  }
});

function accessJwt(exp = Math.floor(Date.now() / 1000) + 300): string {
  const claims = btoa(JSON.stringify({ exp })).replace(/=+$/g, "");
  return `h.${claims}.s`;
}
