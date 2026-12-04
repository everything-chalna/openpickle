//! Local files to send as message attachments, and the limits the clients check before
//! uploading. See `docs/file-attachments.md`.
//!
//! The upload request itself has not been captured from the iOS app yet:
//! [`ATTACHMENT_UPLOAD_VERIFIED`] stays `false` until it is, and apps must not send a guessed
//! upload to the live server while it is.

use std::fmt;

/// Whether [`PickleClient::upload_attachment`](crate::PickleClient::upload_attachment) matches
/// captured iOS traffic. It does not yet: the path comes from the iOS binary, the body shape is
/// assumed.
pub const ATTACHMENT_UPLOAD_VERIFIED: bool = false;

/// Files one message may carry. Assumed: the iOS queue has a `queue_limit` whose value is unknown.
pub const MAX_ATTACHMENTS: usize = 10;

/// The largest file accepted. Assumed: no server limit has been seen.
pub const MAX_ATTACHMENT_BYTES: usize = 20 * 1024 * 1024;

/// Accepted file extensions, lowercase, with their MIME types.
const TYPES: &[(&str, &str)] = &[
    ("jpg", "image/jpeg"),
    ("jpeg", "image/jpeg"),
    ("png", "image/png"),
    ("heic", "image/heic"),
    ("gif", "image/gif"),
    ("webp", "image/webp"),
    ("pdf", "application/pdf"),
    ("txt", "text/plain"),
    ("md", "text/markdown"),
    ("csv", "text/csv"),
    ("doc", "application/msword"),
    (
        "docx",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ),
    ("xls", "application/vnd.ms-excel"),
    (
        "xlsx",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ),
    ("ppt", "application/vnd.ms-powerpoint"),
    (
        "pptx",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ),
];

/// A file checked against the limits, ready to upload.
#[derive(Clone, PartialEq, Eq)]
pub struct AttachmentFile {
    name: String,
    mime_type: &'static str,
    bytes: bytes::Bytes,
}

impl fmt::Debug for AttachmentFile {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AttachmentFile")
            .field("name", &self.name)
            .field("mime_type", &self.mime_type)
            .field("len", &self.bytes.len())
            .finish()
    }
}

/// Why a file cannot be attached.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum AttachmentRejected {
    #[error("{name}: empty files cannot be attached")]
    Empty { name: String },
    #[error("{name}: {len} bytes is over the {MAX_ATTACHMENT_BYTES}-byte limit")]
    TooLarge { name: String, len: usize },
    #[error("{name}: this file type cannot be attached")]
    UnsupportedType { name: String },
}

impl AttachmentFile {
    /// Checks a file named `name` (its extension decides the type) holding `bytes`.
    pub fn new(
        name: impl Into<String>,
        bytes: impl Into<bytes::Bytes>,
    ) -> Result<Self, AttachmentRejected> {
        let name = name.into();
        let bytes = bytes.into();
        let Some(mime_type) = mime_type(&name) else {
            return Err(AttachmentRejected::UnsupportedType { name });
        };
        if bytes.is_empty() {
            return Err(AttachmentRejected::Empty { name });
        }
        if bytes.len() > MAX_ATTACHMENT_BYTES {
            let len = bytes.len();
            return Err(AttachmentRejected::TooLarge { name, len });
        }
        Ok(Self {
            name,
            mime_type,
            bytes,
        })
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn mime_type(&self) -> &'static str {
        self.mime_type
    }

    pub fn bytes(&self) -> &bytes::Bytes {
        &self.bytes
    }
}

/// The MIME type of an accepted file name, from its extension; `None` when it is not accepted.
pub fn mime_type(name: &str) -> Option<&'static str> {
    let (_, extension) = name.rsplit_once('.')?;
    let extension = extension.to_ascii_lowercase();
    TYPES
        .iter()
        .find(|(known, _)| *known == extension)
        .map(|(_, mime)| *mime)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_extension_decides_the_type_whatever_its_case() {
        let file = AttachmentFile::new("봄 소풍.JPG", vec![1]).unwrap();
        assert_eq!(file.mime_type(), "image/jpeg");
        assert_eq!(mime_type("report.pdf"), Some("application/pdf"));
        assert_eq!(mime_type("clip.mov"), None);
        assert_eq!(mime_type("README"), None);
    }

    #[test]
    fn empty_oversized_and_unknown_files_are_rejected_by_name() {
        assert_eq!(
            AttachmentFile::new("a.png", Vec::new()),
            Err(AttachmentRejected::Empty {
                name: "a.png".into()
            })
        );
        assert_eq!(
            AttachmentFile::new("a.png", vec![0; MAX_ATTACHMENT_BYTES + 1]),
            Err(AttachmentRejected::TooLarge {
                name: "a.png".into(),
                len: MAX_ATTACHMENT_BYTES + 1
            })
        );
        assert!(AttachmentFile::new("a.png", vec![0; MAX_ATTACHMENT_BYTES]).is_ok());
        assert_eq!(
            AttachmentFile::new("a.exe", vec![1]),
            Err(AttachmentRejected::UnsupportedType {
                name: "a.exe".into()
            })
        );
    }
}
