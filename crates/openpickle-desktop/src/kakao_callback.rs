//! The Kakao OAuth redirect that brings the browser back to this app.
use openpickle_api::kakao::KAKAO_REDIRECT_URI;

#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use windows::{ForwardError, forward, listen, register};

/// The URL scheme the Kakao redirect uses.
pub fn scheme() -> &'static str {
    KAKAO_REDIRECT_URI
        .split_once(':')
        .expect("Kakao redirect scheme")
        .0
}

/// Whether `url` is a Kakao redirect to this app. The backend additionally requires an
/// in-memory pending verifier.
pub fn is_callback(url: &str) -> bool {
    url.strip_prefix(KAKAO_REDIRECT_URI)
        .is_some_and(|query| query.starts_with('?'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_kakao_redirects_with_a_query_are_callbacks() {
        assert_eq!(scheme(), "kakao41aae57a320049f89503212f8452b399");
        assert!(is_callback(&format!("{KAKAO_REDIRECT_URI}?code=abc")));
        assert!(is_callback(&format!(
            "{KAKAO_REDIRECT_URI}?error=access_denied"
        )));
        assert!(!is_callback(KAKAO_REDIRECT_URI));
        assert!(!is_callback(&format!("{KAKAO_REDIRECT_URI}x?code=abc")));
        assert!(!is_callback("kakao0://oauth?code=abc"));
        assert!(!is_callback("https://example.com/?code=abc"));
        assert!(!is_callback("--kakao-login"));
    }
}
