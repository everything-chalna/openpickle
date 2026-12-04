# Sending file attachments (design)

Status: design. The upload request has not been captured yet, so everything marked
**unverified** below is a placeholder until a Proxyman capture of the iOS app shows the real
traffic.

## Goal

Let the desktop app and the CLI send photos and files to the character, the way the iOS app
does. The app never talks to a model directly: it talks to Pickle's servers. Passing a file to
the model therefore means uploading it through Pickle's API and sending a message that refers to
the upload. The character's answer then arrives on `GET /api/events` as for any other message.

## What is known

From the repository (captured traffic, iOS 1.1.19):

- Messages already refer to files by attachment path: a sent message carries
  `attachments: ["attachments/<day>/<file>"]` plus `image_meta` for pictures; replies carry
  `inline_images`, `inline_files` and `file_meta`.
- `GET /api/attachments/{path}` and `GET /api/attachments/{path}/thumbnail` download a file and
  its preview. Both clients and the desktop app already use them.
- No upload request appears in any capture the repository was built from.

From the strings in the installed iOS app binary (Pickle 1.1.20, build 202611180503, read with
`strings`; no traffic, so these are names, not shapes):

- The path `api/attachments/pending`, and `api/attachments/pending/` used as a prefix (an id
  follows, probably to cancel or read one pending upload).
- Uploads go through Alamofire's `MultipartFormData` (a part with data, file name and MIME type)
  on a background URL session named `com.pickle.client.attachment-upload`, through an
  `AttachmentUploadSession` with `upload(uploadId:request:fromFile:progress:)`, and the answer
  decodes as `BlobUploadResponse` (keys seen nearby: `blob`, `blob_ref`, `blobs`).
- The composer keeps an outbox queue (`AttachmentOutbox`, `ChatRoomAttachmentQueue`). The
  server-driven UI vocabulary (`ui/vocabulary.json` in the bundle) gives each queued item `id`,
  `preview_path` and `status`; the binary lists the statuses `preparing`, `uploading`,
  `uploaded`, `failed`. The queue has `queue_limit` (a number), `limit_notice` and
  `ready_to_send`. Items can be retried or cancelled (`attachment_retry`, `attachment_cancel`).
- Videos have their own policy (`VideoAttachmentPolicy`, `attachment_video_too_large`,
  `attachment_video_unreadable`).

What the strings do not say, and the capture must show:

1. The exact upload request: method, multipart part name and fields, headers, or whether the
   pending upload returns a presigned URL (for example S3) that the file is then PUT to.
2. The response: the pending id, and whether it already holds the final
   `attachments/<day>/<file>` path.
3. How the sent message refers to the upload: `attachments` paths, pending ids, or something
   else in the `POST /api/rooms/{room}/messages` body, and whether `image_meta` (size,
   blurhash) is sent by the client or computed by the server.
4. The real limits: `queue_limit`, the largest file the server accepts, and which types it
   accepts.

## Flow

1. Read the local file, check it against the limits below, and work out its MIME type from the
   extension.
2. Upload it as a pending attachment (**unverified**: `POST /api/attachments/pending`,
   multipart). Keep the returned reference.
3. Send the message with the references of every uploaded file and the text (which may be
   empty when only files are sent).
4. The sent message shows up in history with its `attachments` paths. The existing download and
   thumbnail code then shows it in the chat and the Archive without changes.

A file that fails to upload is not sent, and neither is the message, so the user never gets a
message that silently lost a file. The desktop app keeps the failed item in the composer.

## Where attachments are accepted

### CLI (`ts/src/cli.ts`)

`pickle send <room> [text] --file <path> [--file <path>]...`

- `--file` may repeat. Flags may come before or after the text words.
- Text becomes optional when at least one file is given.
- Every file is checked before anything is uploaded; one bad file stops the command with a
  message naming it.
- Output stays JSON: the send acknowledgment plus the attachment references it used.

### Desktop app

- A paper clip button left of the composer opens the system file picker (multiple files).
- Dropping files from Finder onto the chat adds them.
- Pasting copied files (Finder copy) adds them. Pasting image data without a file path is out of
  scope for the first version, because GPUI 0.2.2 gives pasted images as raw bytes that would
  need a temporary file and a name.
- Queued files show as removable chips above the composer.
- The send button is enabled when there is text or at least one file. Observer rooms, which
  have no composer, accept no files.

## Limits (assumed until the capture or a server error says otherwise)

| Limit | Assumed value | Why |
| --- | --- | --- |
| Files per message | 10 | The iOS queue has a numeric `queue_limit`; the value is not in the binary. |
| Size per file | 20 MB | A conservative cap; no server limit seen. |
| Types | JPEG, PNG, HEIC, GIF, WebP, PDF, plain text, Markdown, CSV, Word, Excel, PowerPoint | Pictures and the document kinds seen in history (`pdf`, `xlsx`, `md`). |
| Video | Not accepted | iOS has a separate video policy; out of scope for now. |

These live in one place in each client (Rust and TypeScript), so the capture can correct them in
one edit. A server rejection is shown to the user as the server words it.

## Code layout

- `crates/openpickle-api`: a type for a local file to upload (name, MIME type, bytes) with the
  limit checks, the pending upload call, and an `attachments` option on `send_message`. Tests
  use the mock server in `tests/mock_server`.
- `ts/src/client.ts`: the same, with tests in `ts/test/`.
- `ts/src/cli.ts`: the `--file` flag.
- `crates/openpickle-desktop`: picker, drop and paste in the composer (`ui/chat.rs`), a backend
  command that uploads then sends, and the chip row.
- `verify_capture` (Rust and TypeScript) learns the upload request once it is captured, so the
  replay checks guard it like every other request.

## Assumptions

- The upload uses the same bearer token and app headers as every other `/api/` request.
- Uploading is a write the user can see (a file stored on their account). Until the request is
  captured, neither client sends a guessed upload request to the live server: the CLI and the
  app stop before the network call and say the upload API is not verified yet.
- File names keep their Unicode (Korean) characters; history already holds such names.
- One message carries every file picked for it, as the iOS composer queue suggests.

## Out of scope

Reactions, sharing, video, pasted raw image data, and anything outside attachments.
