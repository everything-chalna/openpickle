//! Input steps the gallery and the live example play into their window, so a flow can be looked
//! at without the real keyboard: `key:<keystroke>`, `type:<text>`, `wait:<ms>`,
//! `attach:<file>` (adds a file to the chat composer as the picker or a drop would), `focus`
//! (puts the keyboard focus in the chat composer),
//! `shot:<file>` (saves the window as a PNG) and `quit`.

use gpui::{AnyWindowHandle, App, AsyncApp, Entity, Focusable, Keystroke, Modifiers, Window};
use openpickle_desktop::{app::Shell, ui::chat::ChatView};

/// Plays `steps` into `window`, one every 300 ms unless a `wait:<ms>` step says otherwise.
pub fn run(steps: Vec<String>, window: AnyWindowHandle, cx: &mut App) {
    cx.spawn(async move |cx: &mut AsyncApp| {
        for step in steps {
            let pause = step
                .strip_prefix("wait:")
                .map_or(300, |ms| ms.parse().unwrap());
            cx.background_executor()
                .timer(std::time::Duration::from_millis(pause))
                .await;
            if !step.starts_with("wait:") {
                window
                    .update(cx, |_, window, cx| play(&step, window, cx))
                    .ok();
            }
        }
    })
    .detach();
}

/// The chat screen of the window, alone or inside the app's shell.
fn chat(window: &mut Window, cx: &mut App) -> Entity<ChatView> {
    match window.root::<Shell>().flatten() {
        Some(shell) => shell.read(cx).chat().expect("the chat screen is open"),
        None => window.root::<ChatView>().flatten().expect("a chat screen"),
    }
}

/// Plays one step of input into the window.
pub fn play(step: &str, window: &mut Window, cx: &mut App) {
    let (name, value) = step.split_once(':').unwrap_or((step, ""));
    match name {
        "key" => {
            window.dispatch_keystroke(Keystroke::parse(value).expect("a keystroke"), cx);
        }
        "type" => {
            for typed in value.chars().map(String::from) {
                let keystroke = Keystroke {
                    modifiers: Modifiers::none(),
                    key: typed.clone(),
                    key_char: Some(typed),
                };
                window.dispatch_keystroke(keystroke, cx);
            }
        }
        "attach" => {
            chat(window, cx).update(cx, |chat, cx| chat.add_files(vec![value.into()], cx));
        }
        "focus" => {
            let handle = chat(window, cx).focus_handle(cx);
            window.focus(&handle, cx);
        }
        "quit" => cx.quit(),
        "shot" => shoot(value, window),
        _ => panic!("unknown step {step}"),
    }
    window.refresh();
}

/// Saves the window as it is drawn into a PNG file. A process may read its own windows, so
/// this needs no Screen Recording permission, which `screencapture` does.
#[cfg(target_os = "macos")]
pub fn shoot(path: &str, window: &Window) {
    use std::ffi::{c_char, c_void};

    use raw_window_handle::{HasWindowHandle, RawWindowHandle};

    type Ref = *const c_void;
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Rect {
        x: f64,
        y: f64,
        width: f64,
        height: f64,
    }
    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        static CGRectNull: Rect;
        fn CGWindowListCreateImage(bounds: Rect, list: u32, window: u32, image: u32) -> Ref;
    }
    #[link(name = "ImageIO", kind = "framework")]
    unsafe extern "C" {
        fn CGImageDestinationCreateWithURL(url: Ref, kind: Ref, count: usize, options: Ref) -> Ref;
        fn CGImageDestinationAddImage(destination: Ref, image: Ref, properties: Ref);
        fn CGImageDestinationFinalize(destination: Ref) -> bool;
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFURLCreateFromFileSystemRepresentation(
            allocator: Ref,
            path: *const u8,
            length: isize,
            directory: bool,
        ) -> Ref;
        fn CFStringCreateWithCString(allocator: Ref, text: *const c_char, encoding: u32) -> Ref;
        fn CFRelease(value: Ref);
    }
    #[link(name = "objc")]
    unsafe extern "C" {
        fn sel_registerName(name: *const c_char) -> Ref;
        fn objc_msgSend();
    }
    const ONLY_THIS_WINDOW: u32 = 1 << 3;
    const WITHOUT_SHADOW: u32 = 1 << 0;
    const AT_SCREEN_RESOLUTION: u32 = 1 << 3;
    const UTF8: u32 = 0x0800_0100;

    let handle = HasWindowHandle::window_handle(window).expect("the window's handle");
    let RawWindowHandle::AppKit(handle) = handle.as_raw() else {
        panic!("an AppKit window");
    };
    let view: Ref = handle.ns_view.as_ptr();
    // SAFETY: `view` is the live NSView of this window and the calls are made on the main
    // thread. `objc_msgSend` is called through the signature of the message sent. Every
    // Core Foundation object created here is released once.
    unsafe {
        let untyped = objc_msgSend as unsafe extern "C" fn();
        let object: unsafe extern "C" fn(Ref, Ref) -> Ref = std::mem::transmute(untyped);
        let integer: unsafe extern "C" fn(Ref, Ref) -> isize = std::mem::transmute(untyped);
        let ns_window = object(view, sel_registerName(c"window".as_ptr()));
        let number = integer(ns_window, sel_registerName(c"windowNumber".as_ptr()));
        let image = CGWindowListCreateImage(
            CGRectNull,
            ONLY_THIS_WINDOW,
            number as u32,
            WITHOUT_SHADOW | AT_SCREEN_RESOLUTION,
        );
        assert!(!image.is_null(), "the window could not be read");
        let null = std::ptr::null();
        let url = CFURLCreateFromFileSystemRepresentation(
            null,
            path.as_ptr(),
            path.len() as isize,
            false,
        );
        let png = CFStringCreateWithCString(null, c"public.png".as_ptr(), UTF8);
        let destination = CGImageDestinationCreateWithURL(url, png, 1, null);
        assert!(!destination.is_null(), "{path} could not be opened");
        CGImageDestinationAddImage(destination, image, null);
        assert!(
            CGImageDestinationFinalize(destination),
            "{path} was not written"
        );
        for value in [destination, png, url, image] {
            CFRelease(value);
        }
    }
}

#[cfg(not(target_os = "macos"))]
pub fn shoot(_: &str, _: &Window) {
    panic!("shot: is built for macOS only");
}
