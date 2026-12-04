//! GPUI has no URL-scheme support on Windows, so the scheme is registered for the current
//! user here.
use std::{
    ffi::{OsStr, OsString},
    io,
    os::windows::ffi::OsStrExt,
    ptr,
};

use windows_sys::Win32::{
    Foundation::ERROR_SUCCESS,
    System::Registry::{HKEY_CURRENT_USER, REG_SZ, RegSetKeyValueW},
};

/// Points `scheme:` links at this program for the current user, replacing any earlier
/// registration so the program last used to sign in receives them.
pub fn register(scheme: &str) -> io::Result<()> {
    let key = format!(r"Software\Classes\{scheme}");
    let mut command = OsString::from("\"");
    command.push(std::env::current_exe()?);
    command.push("\" \"%1\"");
    set_string(&key, None, "URL:OpenPickle Kakao sign-in".as_ref())?;
    set_string(&key, Some("URL Protocol"), "".as_ref())?;
    set_string(&format!(r"{key}\shell\open\command"), None, &command)
}

fn set_string(key: &str, name: Option<&str>, value: &OsStr) -> io::Result<()> {
    let key = wide(key.as_ref());
    let name = name.map(|name| wide(name.as_ref()));
    let value = wide(value);
    let status = unsafe {
        RegSetKeyValueW(
            HKEY_CURRENT_USER,
            key.as_ptr(),
            name.as_ref().map_or(ptr::null(), |name| name.as_ptr()),
            REG_SZ,
            value.as_ptr().cast(),
            u32::try_from(std::mem::size_of_val(value.as_slice())).expect("registry value size"),
        )
    };
    if status == ERROR_SUCCESS {
        Ok(())
    } else {
        Err(io::Error::from_raw_os_error(status as i32))
    }
}

fn wide(value: &OsStr) -> Vec<u16> {
    value.encode_wide().chain([0]).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    #[test]
    fn registration_opens_links_with_this_program() {
        let scheme = format!("openpickle-test-{}", uuid::Uuid::new_v4().simple());
        let key = format!(r"HKCU\Software\Classes\{scheme}");
        register(&scheme).unwrap();
        let query = |key: &str, value: &[&str]| {
            let output = Command::new("reg")
                .args(["query", key])
                .args(value)
                .output()
                .unwrap();
            assert!(output.status.success(), "reg query {key}");
            String::from_utf8_lossy(&output.stdout).into_owned()
        };
        let protocol = query(&key, &["/v", "URL Protocol"]);
        let command = query(&format!(r"{key}\shell\open\command"), &["/ve"]);
        Command::new("reg")
            .args(["delete", &key, "/f"])
            .status()
            .unwrap();
        assert!(protocol.contains("URL Protocol    REG_SZ"), "{protocol}");
        let program = std::env::current_exe().unwrap();
        assert!(
            command.contains(&format!("\"{}\" \"%1\"", program.display())),
            "{command}"
        );
    }
}
