---
name: pickle-cli
description: Send a message to the owner's Pickle and wait for the reply, or stream live events, with the pickle CLI (Bun, no extra packages). Use when an agent should talk to Pickle over the character API from the terminal (send --wait, watch, events) instead of the desktop cache or MCP. Covers PICKLE_SESSION_FILE, PICKLE_TOKEN, JSON output, and exit codes.
---

# Pickle CLI

Talk to Pickle through the `pickle` command in this repo (`ts/src/cli.ts`). It is Bun with no runtime dependencies and runs on Linux and macOS. Do not install a service, a LaunchAgent, or anything else on the machine. Do not call the API except by running this CLI, and do not invent paths: the CLI already uses the captured character API.

The schema is [ts/docs/cli-json.md](../../ts/docs/cli-json.md). Pass `--json` every time. Read stdout as one JSON object (or one object per line for `watch`). On failure, read the single JSON object on stderr and the exit code. Do not scrape tokens out of logs; the CLI strips bearer tokens, JWTs, and `ls_…` session tokens from errors.

## Credentials

Give the CLI its own login session. Never set `PICKLE_SESSION_FILE` to the desktop app's `session.json` (`~/Library/Application Support/openpickle/session.json` on macOS, `${XDG_DATA_HOME:-~/.local/share}/openpickle/session.json` on Linux). A shared file signs one of the two out, because every refresh spends the `ls_…` token and writes the next one.

```sh
cd ts
export PICKLE_SESSION_FILE="$HOME/.config/pickle/cli-login-session.json"
bun src/cli.ts login +821012345678   # human step: a texted code, then the file is written
```

The file is `{"login_session_token":"ls_…","expires_at":"…"}`. Each command refreshes it, saves the replacement as mode `0600`, and holds `$PICKLE_SESSION_FILE.lock` until it exits. A second command must wait. The access JWT lives about five minutes and stays in that process; do not copy it into a shell history.

For a one-off call, `PICKLE_TOKEN` may be an access JWT from the app's Authorization header. It expires in about five minutes. When both are set, the session file is used, except `pickle token`, which only reads `PICKLE_TOKEN`.

There is no environment variable to point the CLI at another host. It only talks to `https://character-api-prod.picklemem.com` and refuses a redirect anywhere else.

## Send and wait

```sh
bun src/cli.ts --json send --wait --timeout 120 character "hello"
```

`character` is the owner's room with their Pickle. Any other room id is sent as-is.
Exit 0 and one stdout object means `data.status` is `"replied"`. Use `data.reply.text` (bubbles already unwrapped), `data.reply.id`, `data.sent.client_msg_id`, and the `at_iso` fields. `data.reply.raw_text` still has `<bubble>` tags.

The reply comes from the live event stream. History is read only if that stream drops or the deadline hits without a reply. `--timeout` is seconds, default 120.

| Exit | `error.code` | What to do |
| --- | --- | --- |
| 0 |  | Use `data` |
| 2 | `usage` | Fix the arguments. A locked or symlinked session file is also exit 2 |
| 3 | `auth` | The session is missing or rejected. Do not retry in a loop |
| 4 | `timeout` | No reply in time. Say so; do not invent a reply |
| 5 | `network` or `api` | The API call failed. `error.status` is set for `api` |
| 1 | `internal` | Unexpected failure. Report `error.message` |

SIGINT during the wait exits 0 and prints no object. That is a cancel, not a reply.

## Watch

`watch` is `events`: the same `GET /api/events` stream, one JSON object per line.

```sh
bun src/cli.ts --json history character 120
bun src/cli.ts --json watch --since 120
```

`--since 120` drops live events whose sequence is 120 or lower. `--since 2026-11-20T00:00:00Z` drops events timestamped earlier. A time with no timezone is UTC. The stream does not replay messages from before the process connected; `history` does. Snapshot events that have no sequence still appear (usage, status, the sync revision).

The process reconnects if the stream ends or the connection fails, waiting 0.5s and doubling up to 30s. Exit 3 on auth failure. SIGINT and SIGTERM exit 0. Leave it running only while you still need events, because it holds the session lock.

Without `--json`, each line is the raw event `{"event":"chat","data":{…}}`. With `--json`, that object is `data` inside the envelope. Names and kinds are listed in `ts/README.md` under Events. An assistant message is `event: "chat"` and `data.kind: "assistant"`. `data.text` may wrap bubbles in `<bubble>`.

## What not to do

- Do not read or write the desktop app's session, cache, or lock. The [pickle-sessions](../pickle-sessions/SKILL.md) skill is the read-only cache search; this skill is the live CLI.
- Do not print `PICKLE_TOKEN`, the session file, or `Authorization` headers.
- Do not add a base-URL override, a daemon, or a new package. Run `bun src/cli.ts` from `ts/`.
