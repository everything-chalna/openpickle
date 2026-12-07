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

/// The Kakao redirect in `link`, written the way the backend compares it, or `None` for any
/// other link. The Windows shell hands the program `kakao…://oauth/?code=…`, with a slash
/// the redirect never had. The backend additionally requires an in-memory pending verifier.
pub fn callback(link: &str) -> Option<String> {
    let rest = link.strip_prefix(KAKAO_REDIRECT_URI)?;
    let query = rest.strip_prefix('/').unwrap_or(rest);
    query
        .starts_with('?')
        .then(|| format!("{KAKAO_REDIRECT_URI}{query}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_kakao_redirects_with_a_query_are_callbacks() {
        assert_eq!(scheme(), "kakao41aae57a320049f89503212f8452b399");
        let code = format!("{KAKAO_REDIRECT_URI}?code=abc");
        assert_eq!(callback(&code), Some(code.clone()));
        let denied = format!("{KAKAO_REDIRECT_URI}?error=access_denied");
        assert_eq!(callback(&denied), Some(denied.clone()));
        assert_eq!(callback(KAKAO_REDIRECT_URI), None);
        assert_eq!(callback(&format!("{KAKAO_REDIRECT_URI}x?code=abc")), None);
        assert_eq!(callback(&format!("{KAKAO_REDIRECT_URI}//?code=abc")), None);
        assert_eq!(callback("kakao0://oauth?code=abc"), None);
        assert_eq!(callback("https://example.com/?code=abc"), None);
        assert_eq!(callback("--kakao-login"), None);
    }

    #[test]
    fn the_windows_shell_slash_is_dropped() {
        let passed = format!("{KAKAO_REDIRECT_URI}/?code=abc");
        let canonical = callback(&passed).unwrap();
        assert_eq!(canonical, format!("{KAKAO_REDIRECT_URI}?code=abc"));
        assert_eq!(
            openpickle_api::kakao::KakaoConfig::default()
                .parse_code(&canonical)
                .unwrap(),
            "abc"
        );
    }
}
