// `events` and `watch` share one loop. `send --wait` listens on that same stream and reads
// history only after the stream ends, fails, or reaches its deadline without a reply.

import type { PickleClient } from "./client.ts";
import type { PickleEvent } from "./events.ts";
import {
  CliError,
  EXIT_INTERNAL,
  EXIT_NETWORK,
  TimeoutError,
  atIso,
  isAbortError,
  isTransientError,
  plainBubbles,
} from "./cli-support.ts";
import type { HistoryItem, SendMessageResponse } from "./types.ts";

export const DEFAULT_WAIT_SECONDS = 120;
export const DEFAULT_RECONNECT_DELAY_MS = 500;
export const MAX_RECONNECT_DELAY_MS = 30_000;

export type Since = { kind: "seq"; seq: number } | { kind: "time"; at: number };

/** A sequence cursor is exclusive (`seq > since`). A time cursor is inclusive (`at >= since`). */
export function passesSince(event: PickleEvent, since: Since | undefined): boolean {
  if (since === undefined) return true;
  const cursor = eventCursor(event);
  if (since.kind === "seq") return cursor.seq === undefined || cursor.seq > since.seq;
  return cursor.at === undefined || cursor.at >= since.at;
}

export async function followEvents(options: {
  pickle: PickleClient;
  since: Since | undefined;
  signal: AbortSignal;
  reconnectDelayMs: number;
  onEvent: (event: PickleEvent) => void;
}): Promise<void> {
  let delay = options.reconnectDelayMs;
  while (!options.signal.aborted) {
    let yielded = false;
    try {
      for await (const event of options.pickle.events({ signal: options.signal })) {
        if (options.signal.aborted) return;
        yielded = true;
        if (passesSince(event, options.since)) options.onEvent(event);
      }
    } catch (error) {
      if (options.signal.aborted || isAbortError(error)) return;
      if (!isTransientError(error)) throw error;
    }
    if (options.signal.aborted) return;
    await sleep(delay, options.signal);
    delay = yielded ? options.reconnectDelayMs : Math.min(delay * 2, MAX_RECONNECT_DELAY_MS);
  }
}

export interface WaitReply {
  status: "replied";
  room_id: string;
  waited_ms: number;
  accepted: {
    status: string;
    responder: string;
    seq: number | null;
    client_msg_id: string;
  };
  sent: {
    client_msg_id: string;
    id: string;
    seq: number | null;
    role: "user";
    text: string;
    at: number | null;
    at_iso: string | null;
  };
  reply: {
    id: string;
    seq: number | null;
    role: string;
    text: string;
    raw_text: string;
    at: number | null;
    at_iso: string | null;
  };
}

export async function resolveRoom(
  pickle: PickleClient,
  room: string,
  options: { signal?: AbortSignal; cursor?: boolean } = {},
): Promise<{ id: string; lastSeq: number }> {
  if (room !== "character" && !options.cursor) return { id: room, lastSeq: 0 };
  const { rooms } = await pickle.sync({ signal: options.signal });
  if (room === "character") {
    const own = rooms.find((item) => item.kind === "character");
    if (!own) throw new CliError("api", "no character room in /api/sync", EXIT_NETWORK);
    return { id: own.room_id, lastSeq: seqOf(own.last_seq) };
  }
  const found = rooms.find((item) => item.room_id === room);
  return { id: room, lastSeq: seqOf(found?.last_seq) };
}

export async function sendAndWait(options: {
  pickle: PickleClient;
  room: string;
  text: string;
  timeoutSeconds: number;
  signal: AbortSignal;
  reconnectDelayMs: number;
}): Promise<WaitReply | "cancelled"> {
  const timeoutMs = options.timeoutSeconds * 1000;
  const started = Date.now();
  const deadline = started + timeoutMs;
  const clientMsgId = crypto.randomUUID();
  const operation = new AbortController();
  const onUser = () => operation.abort();
  if (options.signal.aborted) operation.abort();
  else options.signal.addEventListener("abort", onUser, { once: true });
  const timer = setTimeout(() => operation.abort(), Math.max(0, deadline - Date.now()));
  let stage: "sync" | "send" | "wait" = "sync";
  let roomId = options.room;
  let baseline = 0;
  let accepted: (SendMessageResponse & { client_msg_id: string }) | undefined;
  try {
    const resolved = await resolveRoom(options.pickle, options.room, { signal: operation.signal, cursor: true });
    roomId = resolved.id;
    baseline = resolved.lastSeq;
    stage = "send";
    accepted = await options.pickle.sendMessage(roomId, options.text, { clientMsgId, signal: operation.signal });
    stage = "wait";
  } catch (error) {
    if (options.signal.aborted) return "cancelled";
    if (stage === "send" && (operation.signal.aborted || isAbortError(error))) {
      const polled = await pollReply(options.pickle, roomId, baseline, clientMsgId, options.signal);
      if (polled === "cancelled") return "cancelled";
      if (polled) {
        const state = createState(options.text);
        applyHistory(state, polled);
        return finish(state, roomId, clientMsgId, options.text, acceptedFrom(clientMsgId), started);
      }
    }
    if (operation.signal.aborted || isAbortError(error)) throw new TimeoutError(options.timeoutSeconds);
    throw error;
  } finally {
    clearTimeout(timer);
    options.signal.removeEventListener("abort", onUser);
  }
  if (stage !== "wait" || accepted === undefined) throw new TimeoutError(options.timeoutSeconds);
  return waitForReply({
    pickle: options.pickle,
    roomId,
    baseline,
    clientMsgId,
    text: options.text,
    accepted,
    started,
    deadline,
    timeoutSeconds: options.timeoutSeconds,
    signal: options.signal,
    reconnectDelayMs: options.reconnectDelayMs,
  });
}

async function waitForReply(options: {
  pickle: PickleClient;
  roomId: string;
  baseline: number;
  clientMsgId: string;
  text: string;
  accepted: SendMessageResponse & { client_msg_id: string };
  started: number;
  deadline: number;
  timeoutSeconds: number;
  signal: AbortSignal;
  reconnectDelayMs: number;
}): Promise<WaitReply | "cancelled"> {
  const state = createState(options.text);
  while (!state.reply && Date.now() < options.deadline) {
    if (options.signal.aborted) return "cancelled";
    const outcome = await readEvents(options, state);
    if (outcome === "cancel") return "cancelled";
    if (state.reply || outcome === "timeout") break;
    const polled = await pollReply(options.pickle, options.roomId, options.baseline, options.clientMsgId, options.signal);
    if (polled === "cancelled") return "cancelled";
    if (polled) {
      applyHistory(state, polled);
      break;
    }
    await sleep(options.reconnectDelayMs, options.signal);
  }
  if (options.signal.aborted) return "cancelled";
  if (!state.reply) {
    const polled = await pollReply(options.pickle, options.roomId, options.baseline, options.clientMsgId, options.signal);
    if (polled === "cancelled") return "cancelled";
    if (polled) applyHistory(state, polled);
  }
  if (!state.reply) throw new TimeoutError(options.timeoutSeconds);
  return finish(state, options.roomId, options.clientMsgId, options.text, options.accepted, options.started);
}

interface Seen {
  sentSeq: number | null;
  sentAt: number | null;
  sentId: string | null;
  sentText: string;
  reply?: { id: string; seq: number; role: string; raw: string; at: number };
  queued: { id: string; seq: number; prev_seq: number; role: string; text: string; at: number }[];
}

function createState(text: string): Seen {
  return { sentSeq: null, sentAt: null, sentId: null, sentText: text, queued: [] };
}

function absorb(state: Seen, event: PickleEvent, clientMsgId: string, baseline: number): boolean {
  if (event.event !== "chat") return false;
  const data = event.data;
  if (data.kind === "user" && data.id === clientMsgId) {
    state.sentSeq = data.seq;
    state.sentAt = data.at;
    state.sentId = data.id;
    state.sentText = data.text;
    const earlier = state.queued.find((item) => item.seq > baseline && item.prev_seq === data.seq);
    if (earlier) {
      state.reply = replyFrom(earlier);
      return true;
    }
    return false;
  }
  if (data.kind !== "assistant" || data.seq <= baseline) return false;
  const linked = state.sentSeq !== null ? data.prev_seq === state.sentSeq : true;
  if (!linked) {
    state.queued.push(data);
    return false;
  }
  state.reply = replyFrom(data);
  return true;
}

function replyFrom(data: { id: string; seq: number; role: string; text: string; at: number }): Seen["reply"] {
  return { id: data.id, seq: data.seq, role: data.role, raw: data.text, at: data.at };
}

async function readEvents(
  options: {
    pickle: PickleClient;
    baseline: number;
    clientMsgId: string;
    deadline: number;
    signal: AbortSignal;
  },
  state: Seen,
): Promise<"reply" | "eos" | "timeout" | "cancel"> {
  if (options.signal.aborted) return "cancel";
  const remaining = options.deadline - Date.now();
  if (remaining <= 0) return "timeout";
  const eventsAbort = new AbortController();
  const timer = setTimeout(() => eventsAbort.abort(), remaining);
  const stopUser = () => eventsAbort.abort();
  options.signal.addEventListener("abort", stopUser, { once: true });
  try {
    for await (const event of options.pickle.events({ signal: eventsAbort.signal })) {
      if (options.signal.aborted) return "cancel";
      if (absorb(state, event, options.clientMsgId, options.baseline)) return "reply";
    }
    return options.signal.aborted ? "cancel" : "eos";
  } catch (error) {
    if (options.signal.aborted) return "cancel";
    if (isAbortError(error) || eventsAbort.signal.aborted) return "timeout";
    if (isTransientError(error)) return "eos";
    throw error;
  } finally {
    clearTimeout(timer);
    options.signal.removeEventListener("abort", stopUser);
  }
}

interface HistoryMatch {
  sent?: HistoryItem;
  reply: HistoryItem;
}

async function pollReply(
  pickle: PickleClient,
  roomId: string,
  afterSeq: number,
  clientMsgId: string,
  signal: AbortSignal,
): Promise<HistoryMatch | "cancelled" | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  const stopUser = () => controller.abort();
  signal.addEventListener("abort", stopUser, { once: true });
  try {
    let cursor = afterSeq;
    let sent: HistoryItem | undefined;
    for (let page = 0; page < 5; page++) {
      const delta = await pickle.getHistoryDelta(roomId, { afterSeq: cursor, signal: controller.signal });
      const match = matchHistory(delta.items, clientMsgId);
      sent = match.sent ?? sent;
      if (match.reply) return { sent, reply: match.reply };
      if (!delta.has_more || delta.next_after <= cursor) return undefined;
      cursor = delta.next_after;
    }
    return undefined;
  } catch (error) {
    if (signal.aborted) return "cancelled";
    if (isAbortError(error) || isTransientError(error)) return undefined;
    throw error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stopUser);
  }
}

function matchHistory(items: HistoryItem[], clientMsgId: string): { sent?: HistoryItem; reply?: HistoryItem } {
  const sent = items.find((item) => item.id === clientMsgId);
  const linked = items.find((item) => item.role === "assistant" && item.reply_to?.target_id === clientMsgId);
  if (linked) return { sent, reply: linked };
  if (!sent) return {};
  const later = items.filter((item) => item.role === "assistant" && item.seq > sent.seq).sort((a, b) => a.seq - b.seq);
  return { sent, reply: later[0] };
}

function applyHistory(state: Seen, match: HistoryMatch): void {
  if (match.sent) {
    state.sentSeq = match.sent.seq;
    state.sentAt = match.sent.at;
    state.sentId = match.sent.id;
    if (match.sent.text !== undefined) state.sentText = match.sent.text;
  }
  state.reply = {
    id: match.reply.id,
    seq: match.reply.seq,
    role: match.reply.role,
    raw: match.reply.text ?? "",
    at: match.reply.at,
  };
}

function acceptedFrom(clientMsgId: string): SendMessageResponse & { client_msg_id: string } {
  return { status: "ok", responder: "chat", seq: null, client_msg_id: clientMsgId };
}

function finish(
  state: Seen,
  roomId: string,
  clientMsgId: string,
  text: string,
  accepted: SendMessageResponse & { client_msg_id: string },
  started: number,
): WaitReply {
  const reply = state.reply;
  if (!reply) throw new CliError("internal", "reply missing", EXIT_INTERNAL);
  const sentAt = state.sentAt;
  const raw = reply.raw;
  return {
    status: "replied",
    room_id: roomId,
    waited_ms: Math.max(0, Date.now() - started),
    accepted: {
      status: accepted.status,
      responder: accepted.responder,
      seq: accepted.seq,
      client_msg_id: accepted.client_msg_id,
    },
    sent: {
      client_msg_id: clientMsgId,
      id: state.sentId ?? clientMsgId,
      seq: state.sentSeq,
      role: "user",
      text: state.sentText || text,
      at: sentAt,
      at_iso: atIso(sentAt),
    },
    reply: {
      id: reply.id,
      seq: reply.seq,
      role: reply.role,
      text: plainBubbles(raw),
      raw_text: raw,
      at: reply.at,
      at_iso: atIso(reply.at),
    },
  };
}

function eventCursor(event: PickleEvent): { seq?: number; at?: number } {
  if (event.event === "room") return { seq: event.data.last_seq };
  if (event.event === "chat") {
    const data = event.data;
    return {
      seq: "seq" in data && typeof data.seq === "number" ? data.seq : undefined,
      at: "at" in data && typeof data.at === "number" ? data.at : undefined,
    };
  }
  if (event.event === "unknown") return { seq: numberField(event.data, "seq"), at: numberField(event.data, "at") };
  return {};
}

function numberField(value: unknown, key: string): number | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === "number" && Number.isFinite(field) ? field : undefined;
}

function seqOf(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finishWait = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finishWait);
      resolve();
    };
    const timer = setTimeout(finishWait, ms);
    signal.addEventListener("abort", finishWait, { once: true });
  });
}
