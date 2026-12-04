//! Runs the real app on the signed-in account and plays input steps into its window (see
//! `support/steps.rs`), to check a flow end to end against the live server. It sends what the
//! steps send, as the account. For example, to send a picture and save the window afterwards:
//!
//!     live wait:4000 focus attach:/tmp/photo.png type:Look wait:200 key:enter wait:8000 shot:/tmp/sent.png quit

#[path = "support/steps.rs"]
mod steps;

use gpui::{AppContext, Application};
use openpickle_desktop::{app::Shell, assets::Assets, backend, ui};

fn main() {
    let backend::Backend {
        commands,
        updates,
        stop,
    } = backend::start()
        .unwrap_or_else(|_| panic!("OpenPickle is running or its data folder is unusable"));
    let steps: Vec<String> = std::env::args().skip(1).collect();
    Application::new().with_assets(Assets).run(move |cx| {
        ui::bind_keys(cx);
        cx.on_app_quit(move |_| {
            stop.stop();
            async {}
        })
        .detach();
        let window = cx
            .open_window(ui::window_options(cx), |window, cx| {
                cx.new(|cx| Shell::new(commands, updates, window, cx))
            })
            .expect("the main window");
        steps::run(steps, window.into(), cx);
        cx.activate(true);
    });
}
