# Sending file attachments

How the desktop app and the CLI send photos and files to the character. The app never talks to a
model directly: it talks to Pickle's servers. Passing a file to the model therefore means
uploading it through Pickle's API and sending a message that refers to the upload. The character's
answer then arrives on `GET /api/events` as for any other message.

## The captured flow

From a Proxyman capture of Pickle 1.1.22 (build 202611301928) sending one JPEG and one PDF in the
character chat. Every request went to `character-api-prod.picklemem.com`; there is no separate
storage host.

1. `POST /api/attachments?filename=<name>&upload_id=<uuid>` with the file as the raw body,
   `Content-Type` set to its MIME type, and the resumable-upload headers CFNetwork sends for a
   single complete upload (`Upload-Draft-Interop-Version: 6`, `Upload-Complete: ?1`). The answer
   is `{"status":"ok","ref":"attachments/<day>/<name>-<hex id>.<ext>"}`.
2. `POST /api/attachments/pending` with `{"ref": ..., "upload_id": ...}`, answered
   `{"status":"ok"}`. The file now waits in the composer.
3. Right before sending, `DELETE /api/attachments/pending/{upload_id}`, answered
   `{"status":"ok"}`.
4. `POST /api/rooms/{room}/messages` with `attachments: [ref]` beside `text`,
   `client_msg_id` and `in_call`.

The three attachment requests carry the bearer token without the app identity headers, like
thumbnail downloads; the message send carries the full app headers.

In history the server then lists a picture under `attachments` with `image_meta` it computed
(size and blurhash). A document goes under `files` with `file_meta` (name, size, pages), and the
server appends `[file attached: <path>]` to the message text.

## Where attachments are accepted

### CLI (`ts/src/cli.ts`)

`pickle send <room> [text] --file <path> [--file <path>]...`

- `--file` may repeat, also as `--file=<path>`, before or after the text words.
- Text is optional when at least one file is given.
- Every file is checked before anything is uploaded; one bad file stops the command and names it.
- The output is the send acknowledgment plus the attachment paths.

### Desktop app

- The + button left of the composer opens the system file picker (several files).
- Files dropped on the chat join the next message.
- Each file shows as a removable chip above the composer; a refused file is named with the reason.
- The send button shows when there is text or a file. A message may be files alone.
- Paste is not supported: GPUI 0.2.2's clipboard holds only text and images, so a Finder copy
  arrives as text, not as a file.

## Limits (assumed)

The capture shows no limit, so these stay assumptions, kept in one place in each SDK
(`crates/openpickle-api/src/attachment.rs`, `ts/src/attachment.ts`). A server rejection is shown
as the server words it.

| Limit | Assumed value |
| --- | --- |
| Files per message | 10 |
| Size per file | 20 MB |
| Types | JPEG, PNG, HEIC, GIF, WebP, PDF, plain text, Markdown, CSV, Word, Excel, PowerPoint |
| Video | Not accepted |

## Checking it

- Both replay verifiers (`cargo run -p openpickle-api --example verify_capture`,
  `bun scripts/verify-capture.ts`) cover the three attachment requests and compare the raw upload
  body byte for byte.
- `cargo run -p openpickle-desktop --example live -- <steps>` runs the real app on the signed-in
  account and plays steps such as `focus`, `attach:<file>`, `type:<text>`, `key:enter` and
  `shot:<file>`. It sends for real.

## Out of scope

Reactions, sharing, video, pasted image data, and hiding the server's `[file attached: …]` line in
the desktop chat.
