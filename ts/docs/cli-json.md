# Pickle CLI JSON contract

The `pickle` command in `ts/src/cli.ts` is the agent interface. Pass `--json` on every call.
Stdout is one JSON object, or one JSON object per line for `events` and `watch`.
Stderr is empty on success. On failure with `--json`, stderr is one JSON object and stdout is empty.

The executable talks only to `https://character-api-prod.picklemem.com`.
A redirect to any other origin is refused. Nothing in the environment changes that host.

## Envelope

Success:

```json
{"ok":true,"command":"sync","data":{}}
```

Failure:

```json
{"ok":false,"command":"send","error":{"code":"timeout","message":"Timed out after 120s waiting for a reply"}}
```

`command` is JSON `null` when the process fails before it knows the command.
`error.status` is present only for an HTTP error, and it is the status code.
`error.message` never contains a bearer token, a JWT, or a login-session token (`ls_…`).

| `error.code` | Exit | Meaning |
| --- | --- | --- |
| `usage` | 2 | Bad arguments, missing credentials, a locked session file, or a session path that is a symlink or hard link |
| `auth` | 3 | The session file has no token, or the API returned 401 or 403 |
| `timeout` | 4 | `send --wait` did not see a reply in time |
| `network` | 5 | The API could not be reached, or a redirect left the API host |
| `api` | 5 | Any other non-2xx response. `error.status` is set |
| `internal` | 1 | Any other failure |

Exit 0 is success. It is also what `events`, `watch`, and `send --wait` return when SIGINT or SIGTERM stops them before a result. A cancelled wait prints nothing.

Without `--json`, commands that already printed JSON keep that shape (pretty-printed), and failures are plain text on stderr. `events` and `watch` are always one compact JSON object per line.

## `send --wait`

```sh
pickle --json send --wait --timeout 120 character "hello"
```

`--timeout` is seconds, greater than 0, default 120. It bounds sync, the send, and the wait.
The reply is the next stored assistant message on `GET /api/events` (`event` `chat`, `data.kind` `assistant`) whose `prev_seq` is the sent message's `seq`.
Partial replies (`assistant_partial`) do not finish the wait.
If that stream ends or fails first, or the deadline is reached while it is still open, the CLI reads `GET /api/rooms/{room}/history/delta` and uses the assistant item whose `reply_to.target_id` is the sent id, or the next assistant after the sent message. It does not poll while the stream is healthy.

`data`:

| Field | Meaning |
| --- | --- |
| `status` | `"replied"` |
| `room_id` | Room the message was sent to |
| `waited_ms` | Milliseconds from the start of the attempt to the reply |
| `accepted.status` | Send response, `"ok"` when the POST returned |
| `accepted.responder` | Send response, `"chat"` in captured traffic |
| `accepted.seq` | Send response sequence, or `null` |
| `accepted.client_msg_id` | Id generated for the send |
| `sent.client_msg_id` | Same id |
| `sent.id` | Stored id, the same value once the server echoes it |
| `sent.seq` | Stored sequence, or `null` if the echo has not been seen |
| `sent.role` | `"user"` |
| `sent.text` | Text that was sent |
| `sent.at` | Unix seconds, or `null` |
| `sent.at_iso` | ISO-8601 UTC, or `null` |
| `reply.id` | Assistant message id |
| `reply.seq` | Assistant sequence |
| `reply.role` | `"assistant"` |
| `reply.text` | Reply with `<bubble>` tags removed and joined by newlines |
| `reply.raw_text` | Reply as stored, including `<bubble>` tags |
| `reply.at` | Unix seconds |
| `reply.at_iso` | ISO-8601 UTC |

Without `--json` the same object is pretty-printed on its own, with no `ok` or `command` wrapper.
`send` without `--wait` puts the POST response (`status`, `responder`, `seq`, `client_msg_id`) in `data`.

## `events` and `watch`

`watch` is `events`. Both open `GET /api/events` and print each event as one JSON object.
With `--json`, each line is the envelope and `data` is the event. Without it, each line is the event itself:

```json
{"event":"chat","data":{"v":1,"kind":"assistant","id":"…","text":"<bubble>hi</bubble>","seq":6}}
```

Event names and `data.kind` values are the ones in the [Events](../README.md#events) table.
`data` on an unknown event is `{"event":"unknown","name":"…","data":…}`.

The server sends its current snapshot and then changes. The stream has no `since` parameter.
`--since <seq>` drops events that have a `seq` (or a room `last_seq`) less than or equal to that number.
`--since <iso8601>` drops events that have `at` earlier than that instant. A value with no timezone is UTC, so Linux and macOS agree.
Events with neither field, including the opening snapshot, are kept.
Messages that arrived before the process connected are not replayed. Read them with `history <room> <after_seq>`.

If the stream ends or the connection fails with a network error or HTTP 408, 429, or 5xx, the process waits 0.5s, then 1s, doubling up to 30s, and opens the stream again. A yielded event resets the delay. HTTP 401 and 403 stop the process with exit 3. SIGINT and SIGTERM stop it with exit 0.

The process holds the session-file lock until it exits. Two commands cannot share one login session.

## Other commands

For a command that returns one API object (`sync`, `history`, `token`, `phone-call`, `handoff`, `search`, `session`, `register`, `character`, `profile`, `social`, `screen`, `get`, and `send` without `--wait`), `data` is that object.

| Command | `data` |
| --- | --- |
| `explore` | `{"area": "<area or null>", "sections": […]}` after the area filter |
| `attachments` | `{"room_id": "…", "items": [{"date","kind","name","size","path"}]}` |
| `thumbnail`, `download` | `{"path","out","content_type","bytes"}` |
| `export` | `{"dir": "…", "rooms": [{"room_id","kind","items","pages","last_seq"}]}` |
| `login` | `{"user_id","expires_at","saved_to"}` and never the session token |

## Credentials

`PICKLE_SESSION_FILE` is a JSON file `{"login_session_token":"ls_…","expires_at":"…"}` used only by this CLI.
Each command refreshes it once, writes the replacement with mode `0600`, and holds `<file>.lock` until exit.
`PICKLE_TOKEN` is an access JWT of about five minutes. The session file wins when both are set, except for `token`, which reads `PICKLE_TOKEN` only.

Do not point `PICKLE_SESSION_FILE` at the desktop app's `session.json`:

| Platform | Desktop session |
| --- | --- |
| macOS | `~/Library/Application Support/openpickle/session.json` |
| Linux | `${XDG_DATA_HOME:-~/.local/share}/openpickle/session.json` |
| Windows | `%APPDATA%\openpickle\session.json` |
