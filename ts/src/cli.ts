#!/usr/bin/env bun
// Small CLI over PickleClient. Credentials come from one of:
//   PICKLE_SESSION_FILE  a JSON file holding {"login_session_token": "ls_…"}. A CLI command
//                        holds an exclusive lock while it can read or rotate this file.
//                        Never point this at the desktop app's session.json.
//   PICKLE_TOKEN         an access token (the app's Authorization header), valid for 5 minutes.
//
// The executable always talks to https://character-api-prod.picklemem.com. It does not read a
// base URL, host allowlist, or reconnect delay from the environment. `runCli` accepts those
// only as arguments so tests can use a local server.

import { lstatSync, mkdirSync, readFileSync, realpathSync, rmdirSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { DEFAULT_BASE_URL, PickleClient, decodeAccessToken } from "./client.ts";
import {
  DEFAULT_RECONNECT_DELAY_MS,
  DEFAULT_WAIT_SECONDS,
  followEvents,
  resolveRoom,
  sendAndWait,
  type Since,
} from "./cli-stream.ts";
import { CliError, EXIT_AUTH, EXIT_OK, EXIT_USAGE, classifyError, redact } from "./cli-support.ts";
import { saveAttachmentResponse } from "./download.ts";
import type { PickleEvent } from "./events.ts";
import type { HistoryItem, LoginSessionRefresh } from "./types.ts";

const USAGE = `usage: PICKLE_SESSION_FILE=<file> pickle <command>
       PICKLE_TOKEN=<jwt> pickle <command>

  login <phone> [carrier]      sign in with a texted code and write PICKLE_SESSION_FILE;
                               <phone> is E.164, e.g. +821012345678
  token                        claims and remaining lifetime of PICKLE_TOKEN
  sync                         rooms with cursors and unread counts
  history <room> [after_seq]   room history after a sequence number (default 0)
  send <room> <text>           send a message; <room> may be "character"
                               --wait   print one JSON object when the reply arrives
                               --timeout <sec>   wait limit (default ${DEFAULT_WAIT_SECONDS}); requires --wait
  phone-call <id>              read a phone call's current status and transcript
  handoff <name>               read one task's plan and progress log
  search <query>               messages containing <query>, newest first, one per line:
                               seq, date, label and the snippet with matches in [brackets]
  explore [area]               Explore sections and their offers: title, call to action and
                               how many asked; [area] (e.g. money, travel) keeps that area only
  attachments <room>           photos and files sent in the room, newest first, one per line:
                               date, kind (image or file), file name, size (bytes for
                               files, width x height for images) and the attachment path
  thumbnail <path> <out file>  write the JPEG thumbnail of an attachment path to <out file>
  download <path> <out file>   write the attachment itself, the original file, to <out file>
  export <dir>                 write the full history of every room to <dir>/<room_id>.json
  events | watch               stream live events, one JSON object per line; watch is events
                               --since <seq|iso8601>   drop older sequenced or timestamped events
  session | register | character | profile | social
  screen <kind> [key=value]... server-driven screen data, e.g. "screen handoffs"
  get <path>                   GET any path, e.g. "get /api/secure/transfers"

  --json                       one JSON envelope per result; errors are JSON on stderr

exit codes: 0 ok (or a stream stopped by SIGINT), 2 usage, 3 auth, 4 timeout, 5 network or API`;

export interface RunCliOptions {
  /** Defaults to process.env. Only PICKLE_SESSION_FILE and PICKLE_TOKEN are read from it. */
  env?: NodeJS.ProcessEnv;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  /** Test hook. The executable does not set this and does not read a base URL from the environment. */
  baseUrl?: string;
  /** Aborts events, watch, and send --wait the way SIGINT does. */
  signal?: AbortSignal;
  /** Test hook for the events reconnect delay, in milliseconds. Not read from the environment. */
  reconnectDelayMs?: number;
}

interface ParsedArgs {
  command: string | undefined;
  args: string[];
  json: boolean;
  wait: boolean;
  timeout: number | undefined;
  since: Since | undefined;
}

interface SessionHandle {
  file: string;
  save(refresh: LoginSessionRefresh): Promise<void>;
  release(): void;
  detach(): void;
}

export async function runCli(argv: string[], options: RunCliOptions = {}): Promise<number> {
  const env = options.env ?? process.env;
  const writeOut = options.stdout ?? ((text: string) => process.stdout.write(text));
  const writeErr = (text: string) => {
    const redacted = redact(text);
    const sink = options.stderr ?? ((line: string) => process.stderr.write(line));
    sink(redacted.endsWith("\n") ? redacted : `${redacted}\n`);
  };
  const userStop = new AbortController();
  if (options.signal) {
    if (options.signal.aborted) userStop.abort();
    else options.signal.addEventListener("abort", () => userStop.abort(), { once: true });
  }
  const reconnectDelayMs = options.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS;
  const baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
  let command: string | undefined;
  let session: SessionHandle | undefined;
  let wantsJson = argvRequestsJson(argv);
  try {
    const parsed = parseArgv(argv);
    command = parsed.command;
    wantsJson = parsed.json;
    assertFlags(parsed);
    const sessionFile = env.PICKLE_SESSION_FILE;
    const token = env.PICKLE_TOKEN?.replace(/^Bearer\s+/i, "");
    if (!parsed.command || (!sessionFile && !token)) {
      throw new CliError("usage", "Missing command or credentials", EXIT_USAGE, undefined, true);
    }
    session =
      sessionFile && parsed.command !== "token"
        ? openSessionFile(sessionFile, parsed.command === "login", writeErr)
        : undefined;
    const json = parsed.json;
    const printData = (name: string, value: unknown) => {
      const payload = json ? { ok: true, command: name, data: value } : value;
      writeOut(`${JSON.stringify(payload, null, json ? undefined : 2)}\n`);
    };
    const printEvent = (name: string, event: PickleEvent) => {
      const payload = json ? { ok: true, command: name, data: event } : event;
      writeOut(`${JSON.stringify(payload)}\n`);
    };

    if (parsed.command === "login") {
      const [phone, carrier] = parsed.args;
      if (!phone || !session) usage("PICKLE_SESSION_FILE=<file> pickle login <phone> [carrier]");
      const signedOut = new PickleClient({ baseUrl });
      const { pending_id, expires_in } = await signedOut.requestPhoneCode(phone, { carrier });
      const prompt = createInterface({ input: process.stdin, output: process.stderr });
      const code = (await prompt.question(`Code texted to ${phone} (valid ${expires_in / 60} min): `)).trim();
      prompt.close();
      const issued = await signedOut.verifyPhoneCode(pending_id, code);
      await session.save(issued);
      printData("login", { user_id: issued.user_id, expires_at: issued.expires_at, saved_to: sessionFile });
      return EXIT_OK;
    }

    const pickle = session
      ? new PickleClient({
          loginSession: { token: readSessionToken(session.file), onRotate: session.save },
          baseUrl,
        })
      : new PickleClient({ accessToken: token!, baseUrl });

    switch (parsed.command) {
      case "token": {
        if (!token) usage("token reads PICKLE_TOKEN");
        const claims = decodeAccessToken(token);
        printData("token", { ...claims, expires_in_s: claims.exp - Math.floor(Date.now() / 1000) });
        break;
      }
      case "sync":
        printData("sync", await pickle.sync());
        break;
      case "history": {
        const [room, afterSeq = "0"] = parsed.args;
        if (!room || !/^\d+$/.test(afterSeq)) usage("history <room> [after_seq]");
        const resolved = await resolveRoom(pickle, room);
        printData("history", await pickle.getHistoryDelta(resolved.id, { afterSeq: Number(afterSeq) }));
        break;
      }
      case "send": {
        const [room, ...words] = parsed.args;
        if (!room || words.length === 0) usage("send <room> <text>");
        const text = words.join(" ");
        if (!parsed.wait) {
          const resolved = await resolveRoom(pickle, room);
          printData("send", await pickle.sendMessage(resolved.id, text));
          break;
        }
        const unbind = bindStopSignals(userStop);
        try {
          const result = await sendAndWait({
            pickle,
            room,
            text,
            timeoutSeconds: parsed.timeout ?? DEFAULT_WAIT_SECONDS,
            signal: userStop.signal,
            reconnectDelayMs,
          });
          if (result === "cancelled") return EXIT_OK;
          printData("send", result);
        } finally {
          unbind();
        }
        break;
      }
      case "phone-call": {
        const [callId, ...rest] = parsed.args;
        if (!callId || rest.length !== 0) usage("phone-call <id>");
        printData("phone-call", await pickle.getPhoneCall(callId));
        break;
      }
      case "handoff": {
        if (parsed.args.length === 0) usage("handoff <name>");
        printData("handoff", await pickle.getHandoff(parsed.args.join(" ")));
        break;
      }
      case "search": {
        if (parsed.args.length === 0) usage("search <query>");
        const result = await pickle.searchMessages(parsed.args.join(" "));
        if (json) printData("search", result);
        else {
          for (const item of result.items) {
            const snippet = item.segments.map((part) => (part.match ? `[${part.text}]` : part.text)).join("");
            writeOut(`${item.seq}\t${item.date_label}\t${item.label}\t${snippet}\n`);
          }
        }
        break;
      }
      case "explore": {
        const [area] = parsed.args;
        const { sections } = await pickle.getExploreSections();
        const filtered = sections
          .map((section) => ({
            ...section,
            items: area ? section.items.filter((offer) => offer.areas.includes(area)) : section.items,
          }))
          .filter((section) => section.items.length > 0);
        if (json) {
          printData("explore", { area: area ?? null, sections: filtered });
          break;
        }
        for (const section of filtered) {
          writeOut(`${section.title}\n`);
          for (const offer of section.items) {
            writeOut(`  ${offer.title}\t${offer.cta_label}\t${offer.accepted_users_label}\n`);
          }
        }
        break;
      }
      case "attachments": {
        const [room] = parsed.args;
        if (!room) usage("attachments <room>");
        const resolved = await resolveRoom(pickle, room);
        const items = [];
        const seen = new Set<string>();
        for await (const item of newestFirst(pickle, resolved.id)) {
          const paths = [
            ...(item.attachments ?? []),
            ...Object.keys(item.image_meta ?? {}),
            ...Object.keys(item.file_meta ?? {}),
          ];
          for (const path of paths) {
            if (seen.has(path)) continue;
            seen.add(path);
            const image = item.image_meta?.[path];
            const file = item.file_meta?.[path];
            const row = {
              date: new Date(item.at * 1000).toISOString().slice(0, 10),
              kind: image ? "image" : "file",
              name: file?.name ?? path.slice(path.lastIndexOf("/") + 1),
              size: image ? `${image.w}x${image.h}` : file ? String(file.size) : "-",
              path,
            };
            items.push(row);
            if (!json) writeOut(`${row.date}\t${row.kind}\t${row.name}\t${row.size}\t${row.path}\n`);
          }
        }
        if (json) printData("attachments", { room_id: resolved.id, items });
        break;
      }
      case "thumbnail": {
        const [path, out] = parsed.args;
        if (!path || !out) usage("thumbnail <path> <out file>");
        const { bytes, contentType } = await pickle.getAttachmentThumbnail(path);
        await writeFile(out, bytes);
        if (json) printData("thumbnail", { path, out, content_type: contentType, bytes: bytes.length });
        else writeErr(`${contentType}, ${bytes.length} bytes written to ${out}\n`);
        break;
      }
      case "download": {
        const [path, out] = parsed.args;
        if (!path || !out) usage("download <path> <out file>");
        const response = await pickle.getAttachmentResponse(path);
        const bytes = await saveAttachmentResponse(response, out);
        const contentType = response.headers.get("content-type") ?? "";
        if (json) printData("download", { path, out, content_type: contentType, bytes });
        else writeErr(`${contentType}, ${bytes} bytes written to ${out}\n`);
        break;
      }
      case "export": {
        const [dir] = parsed.args;
        if (!dir) usage("export <dir>");
        await mkdir(dir, { recursive: true });
        const sync = await pickle.sync();
        await writeFile(join(dir, "sync.json"), JSON.stringify(sync, null, 2));
        const written = [];
        for (const room of sync.rooms) {
          const pages = [];
          for await (const page of pickle.history(room.room_id)) pages.push(page);
          const merged = {
            room,
            items: pages.flatMap((page) => page.items),
            reactions: pages.flatMap((page) => page.reactions),
            card_states: pages.flatMap((page) => page.card_states),
            pages: pages.length,
          };
          await writeFile(join(dir, `${room.room_id}.json`), JSON.stringify(merged, null, 2));
          const who = room.peer?.display_name ?? "(your character)";
          written.push({
            room_id: room.room_id,
            kind: room.kind,
            items: merged.items.length,
            pages: pages.length,
            last_seq: room.last_seq,
          });
          if (!json) {
            writeErr(`${room.kind} ${who}: ${merged.items.length} items, ${pages.length} pages, last_seq ${room.last_seq}\n`);
          }
        }
        if (json) printData("export", { dir, rooms: written });
        break;
      }
      case "events":
      case "watch": {
        const name = parsed.command === "watch" ? "watch" : "events";
        if (parsed.args.length !== 0) usage(`${name} takes no arguments`);
        const unbind = bindStopSignals(userStop);
        try {
          if (userStop.signal.aborted) return EXIT_OK;
          await followEvents({
            pickle,
            since: parsed.since,
            signal: userStop.signal,
            reconnectDelayMs,
            onEvent: (event) => printEvent(name, event),
          });
        } finally {
          unbind();
        }
        break;
      }
      case "session":
        printData("session", await pickle.startSession());
        break;
      case "register":
        printData("register", await pickle.registerAccount());
        break;
      case "character":
        printData("character", await pickle.getCharacter());
        break;
      case "profile":
        printData("profile", await pickle.getProfile());
        break;
      case "social":
        printData("social", await pickle.getSocialSnapshot());
        break;
      case "screen": {
        const [kind, ...pairs] = parsed.args;
        if (!kind) usage("screen <kind> [key=value]...");
        const query = Object.fromEntries(
          pairs.map((pair) => {
            const at = pair.indexOf("=");
            return at === -1 ? [pair, ""] : [pair.slice(0, at), pair.slice(at + 1)];
          }),
        );
        printData("screen", await pickle.getScreen(kind, query));
        break;
      }
      case "get": {
        const [path] = parsed.args;
        if (!path) usage("get <path>");
        printData("get", await pickle.request("GET", path.startsWith("/") ? path : `/${path}`));
        break;
      }
      default:
        usage(`Unknown command ${parsed.command}`);
    }
    return EXIT_OK;
  } catch (error) {
    if (userStop.signal.aborted && (!(error instanceof CliError) || error.code === "timeout")) return EXIT_OK;
    const cliError = error instanceof CliError ? error : classifyError(error);
    report(writeErr, wantsJson, command, cliError);
    return cliError.exitCode;
  } finally {
    session?.detach();
    session?.release();
  }
}

function report(writeErr: (text: string) => void, json: boolean, command: string | undefined, error: CliError): void {
  const message = redact(error.message);
  if (json) {
    const body = {
      ok: false as const,
      command: command ?? null,
      error: {
        code: error.code,
        message,
        ...(error.status !== undefined ? { status: error.status } : {}),
      },
    };
    writeErr(`${JSON.stringify(body)}\n`);
    return;
  }
  if (error.showUsage) {
    if (message !== USAGE) writeErr(`${message}\n`);
    writeErr(`${USAGE}\n`);
    return;
  }
  writeErr(`${message}\n`);
}

function argvRequestsJson(argv: string[]): boolean {
  for (const arg of argv) {
    if (arg === "--") return false;
    if (arg === "--json") return true;
  }
  return false;
}

function usage(message: string): never {
  throw new CliError("usage", message, EXIT_USAGE, undefined, true);
}

function parseArgv(argv: string[]): ParsedArgs {
  let json = false;
  let wait = false;
  let timeout: number | undefined;
  let since: Since | undefined;
  const positionals: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "--") {
      positionals.push(...argv.slice(index + 1));
      break;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--wait") {
      wait = true;
      continue;
    }
    if (arg === "--timeout" || arg.startsWith("--timeout=")) {
      const value = arg.startsWith("--timeout=") ? arg.slice("--timeout=".length) : argv[++index];
      timeout = parseTimeout(value);
      continue;
    }
    if (arg === "--since" || arg.startsWith("--since=")) {
      const value = arg.startsWith("--since=") ? arg.slice("--since=".length) : argv[++index];
      if (value === undefined) usage("--since expects a sequence number or an ISO-8601 time");
      since = parseSince(value);
      continue;
    }
    if (arg.startsWith("-")) usage(`Unknown flag ${arg}`);
    positionals.push(arg);
  }
  return { command: positionals[0], args: positionals.slice(1), json, wait, timeout, since };
}

function assertFlags(parsed: ParsedArgs): void {
  if (parsed.wait && parsed.command !== "send") usage("--wait is only valid with send");
  if (parsed.timeout !== undefined && !parsed.wait) usage("--timeout requires --wait");
  if (parsed.since && parsed.command !== "events" && parsed.command !== "watch") {
    usage("--since is only valid with events or watch");
  }
}

function parseTimeout(value: string | undefined): number {
  if (value === undefined || !/^\d+(\.\d+)?$/.test(value)) usage("--timeout expects seconds greater than 0");
  const seconds = Number(value);
  if (!(seconds > 0) || seconds > 24 * 60 * 60) usage("--timeout expects seconds greater than 0");
  return seconds;
}

function parseSince(value: string): Since {
  if (/^\d+$/.test(value)) {
    const seq = Number(value);
    if (!Number.isSafeInteger(seq)) usage("--since sequence is out of range");
    return { kind: "seq", seq };
  }
  const zoned = /[zZ]$/.test(value) || /[+-]\d{2}:\d{2}$/.test(value);
  const asUtc = zoned || !value.includes("T") ? value : `${value}Z`;
  const parsed = Date.parse(asUtc);
  if (Number.isNaN(parsed)) usage("--since expects a sequence number or an ISO-8601 time");
  return { kind: "time", at: parsed / 1000 };
}

function bindStopSignals(controller: AbortController): () => void {
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  return () => {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  };
}

/** Locks this path before reading it or issuing fresh credentials. Never reclaim another lock. */
function openSessionFile(input: string, createParent: boolean, writeErr: (text: string) => void): SessionHandle {
  const parent = dirname(input);
  if (createParent) mkdirSync(parent, { recursive: true });
  let file = join(realpathSync.native(parent), basename(input));
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.nlink > 1) {
      throw new CliError(
        "usage",
        "PICKLE_SESSION_FILE must be a regular file without symlinks or hard links to it",
        EXIT_USAGE,
      );
    }
    file = realpathSync.native(file);
  } catch (error) {
    if (error instanceof CliError) throw error;
    if (!createParent || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const lock = `${file}.lock`;
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    throw new CliError(
      "usage",
      `Session file is locked: ${lock}. Remove the lock only after confirming no CLI command is using the session.`,
      EXIT_USAGE,
    );
  }
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try {
      rmdirSync(lock);
    } catch {
      writeErr(`Could not remove the session lock: ${lock}\n`);
    }
  };
  process.once("exit", release);
  return {
    file,
    async save(refresh: LoginSessionRefresh) {
      const next = { login_session_token: refresh.login_session_token, expires_at: refresh.expires_at };
      const temporary = join(lock, "next");
      try {
        await writeFile(temporary, JSON.stringify(next), { mode: 0o600, flag: "wx" });
        await rename(temporary, file);
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => {});
        throw error;
      }
    },
    release,
    detach() {
      process.off("exit", release);
    },
  };
}

function readSessionToken(file: string): string {
  const text = readFileSync(file, "utf8");
  let token: unknown;
  try {
    token = JSON.parse(text)?.login_session_token;
  } catch {}
  if (typeof token !== "string" || token.length === 0) {
    throw new CliError("auth", "PICKLE_SESSION_FILE must contain a nonempty login_session_token", EXIT_AUTH);
  }
  return token;
}

async function* newestFirst(pickle: PickleClient, roomId: string): AsyncGenerator<HistoryItem> {
  const { messages } = await pickle.getHistory(roomId);
  yield* [...messages].reverse();
  let beforeSeq = messages[0]?.seq;
  while (beforeSeq !== undefined) {
    const page = await pickle.getHistoryPage(roomId, { beforeSeq });
    yield* [...page.messages].reverse();
    if (!page.has_more || page.next_before >= beforeSeq) return;
    beforeSeq = page.next_before;
  }
}

if (import.meta.main) {
  const code = await runCli(process.argv.slice(2));
  process.exit(code);
}
