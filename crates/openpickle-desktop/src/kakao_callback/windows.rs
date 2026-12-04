//! GPUI has no URL-scheme support on Windows, so the scheme is registered for the current
//! user here. Windows starts a new process for every callback link; that process hands the
//! link over a named pipe to the instance holding the pending sign-in.
use std::{
    ffi::{OsStr, OsString},
    fs::{File, OpenOptions},
    io::{self, BufRead, BufReader, Read, Write},
    os::windows::{
        ffi::OsStrExt,
        io::{AsRawHandle, FromRawHandle},
    },
    ptr, thread,
    time::Duration,
};

use futures::channel::mpsc::UnboundedSender;
use windows_sys::Win32::{
    Foundation::{ERROR_PIPE_BUSY, ERROR_PIPE_CONNECTED, ERROR_SUCCESS, INVALID_HANDLE_VALUE},
    Storage::FileSystem::{FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_DUPLEX},
    System::{
        Pipes::{
            ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, GetNamedPipeServerProcessId,
            PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_WAIT,
        },
        Registry::{HKEY_CURRENT_USER, REG_SZ, RegSetKeyValueW},
        RemoteDesktop::ProcessIdToSessionId,
        Threading::GetCurrentProcessId,
    },
    UI::WindowsAndMessaging::AllowSetForegroundWindow,
};

use super::callback;

/// The listener's reply once the link is queued for the window.
const ACCEPTED: u8 = 1;
/// Longer than any Kakao redirect; bounds what a client can make the listener buffer.
const MAX_LINK: u64 = 8 * 1024;
/// How long a launch waits while the listener finishes the previous link.
const BUSY_RETRIES: u32 = 40;
const BUSY_DELAY: Duration = Duration::from_millis(50);

pub enum ForwardError {
    /// No OpenPickle is running in this Windows session.
    NoInstance,
    /// A listener exists but did not take the link.
    Failed(io::Error),
}

impl From<io::Error> for ForwardError {
    fn from(error: io::Error) -> Self {
        Self::Failed(error)
    }
}

/// The pipe of the OpenPickle in this Windows session. Other sessions, and so other signed-in
/// users, get their own.
fn pipe_name() -> String {
    let mut session = 0;
    unsafe { ProcessIdToSessionId(GetCurrentProcessId(), &mut session) };
    format!(r"\\.\pipe\openpickle-kakao-callback-{session}")
}

/// Hands Kakao callback links from later launches to `callbacks` until the program exits.
/// Fails when another instance already listens.
pub fn listen(callbacks: UnboundedSender<String>) -> io::Result<()> {
    listen_on(&pipe_name(), callbacks)
}

/// Gives `link` to the running instance and lets it come to the front.
pub fn forward(link: &str) -> Result<(), ForwardError> {
    forward_to(&pipe_name(), link)
}

fn listen_on(name: &str, callbacks: UnboundedSender<String>) -> io::Result<()> {
    let name = wide(name.as_ref());
    // One instance, reused for each client in turn. The default security lets other
    // accounts read but not write, and remote clients are rejected.
    let handle = unsafe {
        CreateNamedPipeW(
            name.as_ptr(),
            PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
            1,
            1,
            MAX_LINK as u32,
            0,
            ptr::null(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    let pipe = unsafe { File::from_raw_handle(handle) };
    thread::Builder::new()
        .name("kakao-callbacks".into())
        .spawn(move || {
            loop {
                let connected = unsafe { ConnectNamedPipe(pipe.as_raw_handle(), ptr::null_mut()) }
                    != 0
                    || io::Error::last_os_error().raw_os_error()
                        == Some(ERROR_PIPE_CONNECTED as i32);
                if connected {
                    receive(&pipe, &callbacks).ok();
                }
                unsafe { DisconnectNamedPipe(pipe.as_raw_handle()) };
            }
        })?;
    Ok(())
}

fn receive(pipe: &File, callbacks: &UnboundedSender<String>) -> io::Result<()> {
    let mut line = Vec::new();
    BufReader::new(pipe.take(MAX_LINK)).read_until(b'\n', &mut line)?;
    let Ok(line) = String::from_utf8(line) else {
        return Ok(());
    };
    let Some(link) = callback(line.trim_end_matches('\n')) else {
        return Ok(());
    };
    if callbacks.unbounded_send(link).is_ok() {
        let mut pipe = pipe;
        pipe.write_all(&[ACCEPTED])?;
        // Disconnecting discards unread bytes; wait until the client has the reply.
        pipe.sync_all()?;
    }
    Ok(())
}

fn forward_to(name: &str, link: &str) -> Result<(), ForwardError> {
    let mut pipe = connect(name)?;
    let mut server = 0;
    // Windows lets only the foreground process raise windows. This process was started by
    // the browser the user is looking at, so it passes that right on.
    if unsafe { GetNamedPipeServerProcessId(pipe.as_raw_handle(), &mut server) } != 0 {
        unsafe { AllowSetForegroundWindow(server) };
    }
    pipe.write_all(format!("{link}\n").as_bytes())?;
    let mut reply = [0];
    pipe.read_exact(&mut reply)?;
    if reply[0] == ACCEPTED {
        Ok(())
    } else {
        Err(io::Error::new(io::ErrorKind::InvalidData, "unexpected reply").into())
    }
}

fn connect(name: &str) -> Result<File, ForwardError> {
    for _ in 0..BUSY_RETRIES {
        match OpenOptions::new().read(true).write(true).open(name) {
            Ok(pipe) => return Ok(pipe),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                return Err(ForwardError::NoInstance);
            }
            Err(error) if error.raw_os_error() == Some(ERROR_PIPE_BUSY as i32) => {
                thread::sleep(BUSY_DELAY);
            }
            Err(error) => return Err(error.into()),
        }
    }
    Err(io::Error::from_raw_os_error(ERROR_PIPE_BUSY as i32).into())
}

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
    use futures::channel::mpsc;
    use openpickle_api::kakao::KAKAO_REDIRECT_URI;
    use std::process::Command;

    fn test_pipe() -> String {
        format!(
            r"\\.\pipe\openpickle-test-{}",
            uuid::Uuid::new_v4().simple()
        )
    }

    #[test]
    fn a_later_launch_hands_its_link_to_the_running_instance() {
        let name = test_pipe();
        let (callbacks, mut received) = mpsc::unbounded();
        listen_on(&name, callbacks).unwrap();
        let first = format!("{KAKAO_REDIRECT_URI}?code=first");
        let second = format!("{KAKAO_REDIRECT_URI}?code=second");
        forward_to(&name, &first).unwrap_or_else(|_| panic!("first link refused"));
        forward_to(&name, &second).unwrap_or_else(|_| panic!("second link refused"));
        assert_eq!(received.try_next().unwrap(), Some(first));
        assert_eq!(received.try_next().unwrap(), Some(second));
    }

    #[test]
    fn only_kakao_callbacks_are_accepted() {
        let name = test_pipe();
        let (callbacks, mut received) = mpsc::unbounded();
        listen_on(&name, callbacks).unwrap();
        assert!(matches!(
            forward_to(&name, "https://example.com/?code=x"),
            Err(ForwardError::Failed(_))
        ));
        assert!(received.try_next().is_err());
    }

    #[test]
    fn a_link_from_the_windows_shell_arrives_as_the_redirect() {
        let name = test_pipe();
        let (callbacks, mut received) = mpsc::unbounded();
        listen_on(&name, callbacks).unwrap();
        forward_to(&name, &format!("{KAKAO_REDIRECT_URI}/?code=x"))
            .unwrap_or_else(|_| panic!("link refused"));
        assert_eq!(
            received.try_next().unwrap(),
            Some(format!("{KAKAO_REDIRECT_URI}?code=x"))
        );
    }

    #[test]
    fn without_a_running_instance_nothing_listens() {
        assert!(matches!(
            forward_to(&test_pipe(), &format!("{KAKAO_REDIRECT_URI}?code=x")),
            Err(ForwardError::NoInstance)
        ));
    }

    #[test]
    fn a_second_instance_cannot_take_over_the_pipe() {
        let name = test_pipe();
        listen_on(&name, mpsc::unbounded().0).unwrap();
        assert!(listen_on(&name, mpsc::unbounded().0).is_err());
    }

    #[test]
    fn links_stop_when_the_window_is_gone() {
        let name = test_pipe();
        let (callbacks, received) = mpsc::unbounded();
        listen_on(&name, callbacks).unwrap();
        drop(received);
        assert!(matches!(
            forward_to(&name, &format!("{KAKAO_REDIRECT_URI}?code=x")),
            Err(ForwardError::Failed(_))
        ));
    }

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
