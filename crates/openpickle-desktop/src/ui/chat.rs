//! The chat screen: header, message list, composer and tab bar.

use std::{
    collections::VecDeque,
    io::Read,
    ops::Range,
    path::PathBuf,
    sync::Arc,
    time::{Duration, Instant},
};

use chrono::{DateTime, Local};
use gpui::{
    App, ClipboardItem, Context, Entity, EventEmitter, ExternalPaths, FocusHandle, Focusable,
    Image, ImageFormat, ImageSource, ListAlignment, ListOffset, ListState, MouseButton,
    MouseDownEvent, MouseUpEvent, ObjectFit, PathPromptOptions, Pixels, Point, SharedString,
    Subscription, Task, Window, anchored, deferred, div, img, list, point, prelude::*, px,
};

use openpickle_api::{
    FileMeta, PhoneCallTranscript, ReplyTo,
    attachment::{AttachmentFile, AttachmentRejected, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS},
};

use crate::{
    convert::{file_detail, quoted_reply},
    model::{AttachmentKind, Message, Part, Row, RowKind, append_message_rows},
    protocol::HandoffCard,
    theme,
    ui::{
        Cancel, Find, HEADER_SOLID, Pictures, Tab, chrome, header_cover, header_task_title, icon,
        input::{Copy, InputEvent, SelectAll, TextInput},
        rows::{HandoffCards, RowContext, render_row},
        select::SharedSelection,
        tab_bar, tab_header_with_task,
    },
};

/// How long the message a search result opened stays marked.
const FOUND_MARK: Duration = Duration::from_millis(1600);
/// How much of the conversation before that message shows above it.
const FOUND_CONTEXT: Pixels = px(110.);

/// How fast a drag past an edge scrolls: pixels per second for each pixel past the edge.
const DRAG_SCROLL_RATE: f32 = 14.;
const DRAG_SCROLL_MAX: Pixels = px(2400.);

pub enum ChatEvent {
    /// The user sent this text, with these files.
    Send {
        text: String,
        reply_to: Option<Arc<ReplyTo>>,
        files: Vec<AttachmentFile>,
    },
    /// The user asked for the search screen.
    Search,
    /// The header's menu button was pressed.
    Menu,
    /// The header's Invite button was pressed.
    Invite,
    /// Another tab was chosen in the tab bar.
    Open(Tab),
    /// Browse calls placed by Pickle. This is not a microphone or dial action.
    PhoneCalls,
    /// A markdown link or a room/file card was activated.
    Link(String),
    /// Thumbnails for attachments newly shown in the conversation.
    LoadAttachments(Vec<String>),
    /// A task was drawn for the first time: what its card shows is wanted, by the task's
    /// handoff path.
    LoadHandoffCard(String),
}

pub struct ChatView {
    name: SharedString,
    avatar: Option<ImageSource>,
    /// The pictures on disk, which the messages' files and room links draw from.
    pictures: Entity<Pictures>,
    rows: Vec<Row>,
    list: ListState,
    input: Entity<TextInput>,
    reply_to: Option<Arc<ReplyTo>>,
    /// Files picked or dropped for the next message.
    attachments: Vec<Picked>,
    paths_to_read: VecDeque<PathBuf>,
    reading_file: bool,
    /// Reject picker and disk-read results after a room, permission or draft change.
    attachment_generation: u64,
    /// Why the last file was not added, or why the files cannot be sent.
    attachment_notice: Option<SharedString>,
    can_send: bool,
    room_focus: FocusHandle,
    requested_pictures: std::collections::HashSet<String>,
    /// The task or call each handoff card shows, by the handoff path.
    handoff_cards: HandoffCards,
    requested_handoff_cards: std::collections::HashSet<String>,
    /// The title of the task the character works on, which the header shows under the name.
    active_task: Option<SharedString>,
    /// Redraws running tasks and live calls each second for their elapsed time.
    handoff_clock: Option<Task<()>>,
    /// False once the user scrolled up; the list then stops following new messages.
    at_latest: bool,
    /// The text selected in the conversation. Rows share it to draw and to change it.
    selection: SharedSelection,
    menu: Option<ContextMenu>,
    /// When a drag past an edge last scrolled the list.
    scrolled_at: Option<Instant>,
    /// The rows of the message a search result opened, marked for a moment.
    found: Option<Range<usize>>,
    reveal_generation: u64,
    _found: Option<Task<()>>,
    _subscriptions: Vec<Subscription>,
}

/// The menu a right click in the conversation opens.
struct ContextMenu {
    at: Point<Pixels>,
    /// The text of the message that was clicked, as it was then.
    message: Option<String>,
    reply_target: Option<Arc<ReplyTo>>,
}

fn card_running(card: &HandoffCard) -> bool {
    match card {
        HandoffCard::Task(task) => task.state == "running",
        HandoffCard::Phone(call) => call.live,
    }
}

impl EventEmitter<ChatEvent> for ChatView {}

impl ChatView {
    pub fn new(pictures: Entity<Pictures>, cx: &mut Context<Self>) -> Self {
        let input = cx.new(|cx| TextInput::new("Ask Pickle", cx));
        let mut subscriptions = vec![cx.subscribe(&input, |this, input, event, cx| match event {
            InputEvent::Submitted(_) => this.send(&input, cx),
            // The send button appears and disappears with the text.
            InputEvent::Changed => cx.notify(),
            // One selection at a time: Copy takes whichever is shown.
            InputEvent::Selected => {
                this.selection.borrow_mut().clear();
                cx.notify();
            }
        })];
        subscriptions.push(cx.observe(&pictures, |_, _, cx| cx.notify()));
        let list = ListState::new(0, ListAlignment::Bottom, px(600.));
        let view = cx.entity().downgrade();
        list.set_scroll_handler(move |event, _, cx| {
            let scrolled = event.is_scrolled;
            view.update(cx, |this, cx| {
                if this.at_latest == scrolled {
                    this.at_latest = !scrolled;
                    cx.notify();
                }
            })
            .ok();
        });
        Self {
            name: "Pickle".into(),
            avatar: None,
            pictures,
            rows: Vec::new(),
            list,
            input,
            reply_to: None,
            attachments: Vec::new(),
            paths_to_read: VecDeque::new(),
            reading_file: false,
            attachment_generation: 0,
            attachment_notice: None,
            can_send: true,
            room_focus: cx.focus_handle(),
            requested_pictures: std::collections::HashSet::new(),
            handoff_cards: HandoffCards::new(),
            requested_handoff_cards: std::collections::HashSet::new(),
            active_task: None,
            handoff_clock: None,
            at_latest: true,
            selection: SharedSelection::default(),
            menu: None,
            scrolled_at: None,
            found: None,
            reveal_generation: 0,
            _found: None,
            _subscriptions: subscriptions,
        }
    }

    pub fn set_identity(
        &mut self,
        name: impl Into<SharedString>,
        avatar: Option<ImageSource>,
        cx: &mut Context<Self>,
    ) {
        self.name = name.into();
        self.avatar = avatar;
        cx.notify();
    }

    pub fn set_can_send(&mut self, can_send: bool, cx: &mut Context<Self>) {
        if self.can_send && !can_send {
            self.invalidate_attachment_reads();
        }
        self.can_send = can_send;
        cx.notify();
    }

    pub fn draft(&self, cx: &App) -> String {
        self.input.read(cx).text().to_owned()
    }

    /// A room switch must not carry selections, scroll positions or a different room's draft.
    pub fn switch_room(&mut self, can_send: bool, draft: &str, cx: &mut Context<Self>) {
        self.can_send = can_send;
        self.reply_to = None;
        self.invalidate_attachment_reads();
        self.attachments.clear();
        self.attachment_notice = None;
        self.input.update(cx, |input, cx| input.set_text(draft, cx));
        self.selection.borrow_mut().clear();
        self.selection.borrow_mut().release();
        self.menu = None;
        self.cancel_reveal();
        self.requested_pictures.clear();
        // The cards are asked for again when they are next drawn.
        self.requested_handoff_cards.clear();
        self.list.reset(0);
        self.rows.clear();
        self.at_latest = true;
        cx.notify();
    }

    /// Replaces the rows. Rows before the first changed one keep their measured heights.
    pub fn set_rows(&mut self, rows: Vec<Row>, cx: &mut Context<Self>) {
        self.replace_rows_from(0, rows, cx);
    }

    /// Reprojects only the messages starting at `start`, the end of the retained prefix.
    pub(crate) fn project_rows(
        &mut self,
        start: usize,
        starts: &mut Vec<usize>,
        previous: Option<&Message>,
        messages: &[Message],
        now: DateTime<Local>,
        cx: &mut Context<Self>,
    ) {
        let mut rows = Vec::with_capacity(messages.len());
        let joins_retained_row =
            append_message_rows(&mut rows, starts, start, previous, messages, now);
        if let Some(index) = start.checked_sub(1) {
            let boundary = &mut self.rows[index];
            if boundary.joined_below != joins_retained_row {
                boundary.joined_below = joins_retained_row;
                cx.notify();
            }
        }
        rows.extend(self.activity_row().cloned());
        self.replace_rows_from(start, rows, cx);
    }

    fn activity_row(&self) -> Option<&Row> {
        self.rows
            .last()
            .filter(|row| matches!(row.kind, RowKind::Activity(_)))
    }

    #[cfg(test)]
    pub(crate) fn visible_activity(&self) -> Option<Option<&str>> {
        match self.activity_row().map(|row| &row.kind) {
            Some(RowKind::Activity(label)) => Some(label.as_deref()),
            _ => None,
        }
    }

    /// Activity is a single nonselectable row after all messages.
    pub(crate) fn set_activity(
        &mut self,
        activity: Option<Option<String>>,
        cx: &mut Context<Self>,
    ) {
        let current = self.activity_row();
        let replacement = activity.map(Row::activity);
        if current == replacement.as_ref() {
            return;
        }
        let old_end = self.rows.len();
        let start = old_end - usize::from(current.is_some());
        self.rows.truncate(start);
        self.rows.extend(replacement);
        self.list.splice(start..old_end, self.rows.len() - start);
        cx.notify();
    }

    fn replace_rows_from(&mut self, start: usize, rows: Vec<Row>, cx: &mut Context<Self>) {
        let matched = self.rows[start..]
            .iter()
            .zip(&rows)
            .take_while(|(old, new)| old.same_as(new))
            .count();
        let mut unchanged = start + matched;
        if unchanged == self.rows.len() && matched == rows.len() {
            return;
        }
        let top = self.list.logical_scroll_top();
        let mut replacements = rows.into_iter().skip(matched).peekable();
        // Quotes and reactions change height without changing row identity. Replacing the whole
        // suffix would reset GPUI's scroll position to the first decorated row in it.
        for old in &mut self.rows[unchanged..] {
            let Some(new) = replacements.next_if(|new| old.same_content_as(new)) else {
                break;
            };
            if !old.same_as(&new) {
                *old = new;
                self.list.splice(unchanged..unchanged + 1, 1);
                if top.item_ix == unchanged {
                    self.list.scroll_to(top);
                }
            }
            unchanged += 1;
        }
        if unchanged == self.rows.len() && replacements.peek().is_none() {
            cx.notify();
            return;
        }
        self.selection.borrow_mut().rows_changed(unchanged);
        if self
            .found
            .as_ref()
            .is_some_and(|found| found.end > unchanged)
        {
            self.cancel_reveal();
        }
        self.list
            .splice(unchanged..self.rows.len(), replacements.len());
        self.rows.truncate(unchanged);
        let mut missing = Vec::new();
        for row in replacements {
            if let RowKind::Part(Part::Files(files)) = &row.kind {
                for file in &files.items {
                    let previewable = file.kind == AttachmentKind::Picture
                        || file.path.to_ascii_lowercase().ends_with(".pdf");
                    if previewable && self.requested_pictures.insert(file.path.clone()) {
                        missing.push(file.path.clone());
                    }
                }
            }
            self.rows.push(row);
        }
        if !missing.is_empty() {
            cx.emit(ChatEvent::LoadAttachments(missing));
        }
        cx.notify();
    }

    /// Shows what was read about a task in its card: the task itself, or the call it placed.
    /// The card changes its size with it, so its rows are measured again.
    pub fn set_handoff_card(&mut self, path: String, card: HandoffCard, cx: &mut Context<Self>) {
        for (index, row) in self.rows.iter().enumerate() {
            if matches!(&row.kind, RowKind::Part(Part::PhoneTask { path: shown, .. }) if *shown == path)
            {
                self.list.splice(index..index + 1, 1);
            }
        }
        self.handoff_cards.insert(path, card);
        if self.handoff_clock.is_none() && self.handoff_cards.values().any(card_running) {
            self.handoff_clock = Some(cx.spawn(async move |this, cx| {
                loop {
                    cx.background_executor().timer(Duration::from_secs(1)).await;
                    let running = this.update(cx, |this, cx| {
                        let running = this.handoff_cards.values().any(card_running);
                        if running {
                            cx.notify();
                        } else {
                            this.handoff_clock = None;
                        }
                        running
                    });
                    if !matches!(running, Ok(true)) {
                        break;
                    }
                }
            }));
        }
        cx.notify();
    }

    pub fn set_active_task(&mut self, title: Option<String>, cx: &mut Context<Self>) {
        self.active_task = title.map(Into::into);
        cx.notify();
    }

    /// Takes a newer reading of a call for the cards that already show it.
    pub fn refresh_phone_card(&mut self, call: &PhoneCallTranscript, cx: &mut Context<Self>) {
        let paths: Vec<String> = self
            .handoff_cards
            .iter()
            .filter(|(_, shown)| {
                matches!(shown, HandoffCard::Phone(current) if current.call_id == call.call_id)
            })
            .map(|(path, _)| path.clone())
            .collect();
        for path in paths {
            self.set_handoff_card(path, HandoffCard::Phone(call.clone()), cx);
        }
    }

    /// Scrolls to a message, given the rows it is drawn as, and marks it for a moment. The
    /// list stays where it is put, so the conversation around the message can be read by
    /// scrolling up and down from it.
    pub fn reveal(&mut self, rows: Range<usize>, window: &mut Window, cx: &mut Context<Self>) {
        self.list.scroll_to(ListOffset {
            item_ix: rows.start,
            offset_in_item: px(0.),
        });
        self.at_latest = false;
        // The message would sit right under the header. The end of what came before it is
        // brought into view as well, which takes two frames: the list only knows the heights
        // of the rows above once it has drawn at the new place.
        self.reveal_generation += 1;
        let generation = self.reveal_generation;
        cx.on_next_frame(window, move |this, window, cx| {
            if this.reveal_generation != generation {
                return;
            }
            cx.on_next_frame(window, move |this, _, cx| {
                if this.reveal_generation == generation {
                    this.scroll_by(-FOUND_CONTEXT);
                    cx.notify();
                }
            });
            cx.notify();
        });
        self.found = Some(rows);
        self._found = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(FOUND_MARK).await;
            this.update(cx, |this, cx| {
                this.found = None;
                cx.notify();
            })
            .ok();
        }));
        cx.notify();
    }

    fn cancel_reveal(&mut self) {
        self.found = None;
        self.reveal_generation += 1;
        self._found = None;
    }

    #[cfg(test)]
    pub(crate) fn search_position(&self) -> (Option<usize>, usize) {
        (
            self.found.as_ref().map(|rows| rows.start),
            self.list.logical_scroll_top().item_ix,
        )
    }

    /// Escape closes the menu of a right click, or else drops the selection.
    fn cancel(&mut self, cx: &mut Context<Self>) {
        if self.menu.take().is_none() && self.reply_to.take().is_none() {
            self.selection.borrow_mut().clear();
        }
        cx.notify();
    }

    fn send(&mut self, input: &Entity<TextInput>, cx: &mut Context<Self>) {
        if !self.can_send || self.reading_file {
            return;
        }
        let text = input.update(cx, |input, cx| input.take(cx));
        if !text.trim().is_empty() || !self.attachments.is_empty() {
            self.invalidate_attachment_reads();
            self.scroll_to_latest(cx);
            self.attachment_notice = None;
            cx.emit(ChatEvent::Send {
                text: text.trim().to_owned(),
                reply_to: self.reply_to.take(),
                files: std::mem::take(&mut self.attachments)
                    .into_iter()
                    .map(|picked| picked.file)
                    .collect(),
            });
        }
    }

    /// Opens the system file picker; the files chosen join the next message.
    fn pick_files(&mut self, cx: &mut Context<Self>) {
        let generation = self.attachment_generation;
        let picked = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: true,
            prompt: Some("Attach".into()),
        });
        cx.spawn(async move |this, cx| {
            if let Ok(Ok(Some(paths))) = picked.await {
                this.update(cx, |this, cx| {
                    if this.attachment_generation == generation {
                        this.add_files(paths, cx);
                    }
                })
                .ok();
            }
        })
        .detach();
    }

    /// Adds files to the next message, checked against the attachment limits. A file that does
    /// not pass is left out and the composer says why.
    pub fn add_files(&mut self, paths: Vec<PathBuf>, cx: &mut Context<Self>) {
        if !self.can_send {
            return;
        }
        self.attachment_notice = None;
        self.paths_to_read.extend(paths);
        if !self.reading_file {
            self.read_next_file(cx);
        }
        cx.notify();
    }

    fn invalidate_attachment_reads(&mut self) {
        self.attachment_generation += 1;
        self.paths_to_read.clear();
        self.reading_file = false;
    }

    fn read_next_file(&mut self, cx: &mut Context<Self>) {
        self.reading_file = false;
        let Some(path) = self.paths_to_read.pop_front() else {
            return;
        };
        if self.attachments.len() >= MAX_ATTACHMENTS {
            self.paths_to_read.clear();
            self.attachment_notice =
                Some(format!("At most {MAX_ATTACHMENTS} files per message").into());
            return;
        }
        self.reading_file = true;
        let generation = self.attachment_generation;
        let read = cx
            .background_executor()
            .spawn(async move { read_attachment(&path).map(Picked::new) });
        cx.spawn(async move |this, cx| {
            let result = read.await;
            this.update(cx, |this, cx| {
                if generation != this.attachment_generation {
                    return;
                }
                match result {
                    Ok(new) if this.attachments.iter().any(|old| old.file == new.file) => {}
                    Ok(new) => this.attachments.push(new),
                    Err(reason) => this.attachment_notice = Some(reason.into()),
                }
                this.read_next_file(cx);
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn remove_file(&mut self, index: usize, cx: &mut Context<Self>) {
        if index < self.attachments.len() {
            self.attachments.remove(index);
        }
        self.attachment_notice = None;
        cx.notify();
    }

    fn shows_attachments(&self) -> bool {
        self.can_send
            && (self.reading_file
                || !self.attachments.is_empty()
                || self.attachment_notice.is_some())
    }

    /// How many strips (a reply, the attached files) sit above the composer.
    fn strips(&self) -> usize {
        usize::from(self.visible_reply().is_some()) + usize::from(self.shows_attachments())
    }

    /// The left button went down in the conversation.
    fn press(&mut self, _: &MouseDownEvent, _: &mut Window, cx: &mut Context<Self>) {
        if self.selection.borrow_mut().press_anywhere() {
            cx.notify();
        }
        self.input.update(cx, |input, cx| input.deselect(cx));
    }

    fn release(&mut self, _: &MouseUpEvent, _: &mut Window, _: &mut Context<Self>) {
        self.selection.borrow_mut().release();
    }

    /// The right button went down in the conversation.
    fn open_menu(&mut self, event: &MouseDownEvent, _: &mut Window, cx: &mut Context<Self>) {
        let row = self.selection.borrow_mut().take_context_row();
        let row = row.and_then(|index| self.rows.get(index));
        let message = row
            .map(|row| row.texts().join("\n"))
            .filter(|text| !text.is_empty());
        self.menu = Some(ContextMenu {
            at: event.position,
            message,
            reply_target: row.and_then(|row| row.decorations.reply_target.clone()),
        });
        cx.notify();
    }

    fn prepare_reply(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.can_send
            && let Some(reply) = self.menu.as_ref().and_then(|m| m.reply_target.clone())
        {
            self.reply_to = Some(reply);
            window.focus(&self.input.focus_handle(cx), cx);
        }
    }

    fn copy_selection(&mut self, cx: &mut Context<Self>) {
        if let Some(text) = self.selection.borrow().text(&self.rows) {
            cx.write_to_clipboard(ClipboardItem::new_string(text));
        }
    }

    fn copy_message(&mut self, cx: &mut Context<Self>) {
        if let Some(text) = self.menu.as_ref().and_then(|menu| menu.message.clone()) {
            cx.write_to_clipboard(ClipboardItem::new_string(text));
        }
    }

    fn select_everything(&mut self, cx: &mut Context<Self>) {
        self.selection.borrow_mut().select_all(&self.rows);
        self.input.update(cx, |input, cx| input.deselect(cx));
        cx.notify();
    }

    /// While a selection is dragged past the top or bottom of what the conversation shows,
    /// scrolls it that way, so a drag can reach text that is off screen.
    fn follow_drag(&mut self, window: &mut Window) {
        let past = drag_past_edge(
            window.mouse_position().y,
            window.viewport_size().height,
            self.strips(),
        );
        let scrolling = {
            let mut selection = self.selection.borrow_mut();
            if !window.is_window_active() {
                // The release may have gone to whatever took the window's place.
                selection.release();
            }
            let scrolling = selection.is_extending() && past != px(0.);
            selection.set_scrolling(scrolling);
            scrolling
        };
        if !scrolling {
            self.scrolled_at = None;
            return;
        }
        let now = Instant::now();
        let elapsed = self
            .scrolled_at
            .replace(now)
            .map_or(Duration::from_millis(16), |at| now - at)
            .min(Duration::from_millis(50));
        // Deeper past the edge scrolls faster.
        let speed = (past * DRAG_SCROLL_RATE).clamp(-DRAG_SCROLL_MAX, DRAG_SCROLL_MAX);
        self.scroll_by(speed * elapsed.as_secs_f32());
        window.request_animation_frame();
    }

    /// Scrolls the list by a distance in pixels, down when it is positive.
    fn scroll_by(&mut self, distance: Pixels) {
        let (above, below) = list_padding(self.strips());
        // While the list follows the newest row it reports a place past its end, so the
        // place is brought back to the end before the distance is added.
        let end = self.list.max_offset_for_scrollbar().height + above + below;
        let top = (-self.list.scroll_px_offset_for_scrollbar().y).min(end);
        self.list
            .set_offset_from_scrollbar(point(px(0.), (top + distance).max(px(0.))));
        self.at_latest = self.list.logical_scroll_top().item_ix >= self.rows.len();
    }

    fn context_menu(&self, menu: &ContextMenu, cx: &mut Context<Self>) -> impl IntoElement {
        let item = |label: &'static str, action: fn(&mut Self, &mut Window, &mut Context<Self>)| {
            div()
                .id(label)
                .debug_selector(|| format!("chat-menu-{label}"))
                .h(px(30.))
                .px(px(11.))
                .flex()
                .items_center()
                .rounded(px(7.))
                .hover(|item| item.bg(theme::color(theme::CHROME_SELECTED)))
                .child(label)
                .on_click(cx.listener(move |this, _, window, cx| {
                    action(this, window, cx);
                    this.menu = None;
                    cx.notify();
                }))
        };
        let has_selection = !self.selection.borrow().is_empty();
        let items = div()
            .id("context-menu")
            .occlude()
            .min_w(px(176.))
            .p(px(5.))
            .rounded(px(12.))
            .bg(theme::color(theme::CHROME))
            .border_1()
            .border_color(theme::color(theme::HAIRLINE))
            .shadow_lg()
            .text_size(px(14.))
            .line_height(px(18.))
            .on_mouse_down_out(cx.listener(|this, _, _, cx| {
                this.menu = None;
                cx.notify();
            }))
            .when(has_selection, |menu| {
                menu.child(item("Copy", |this, _, cx| this.copy_selection(cx)))
            })
            .when(menu.message.is_some(), |menu| {
                menu.child(item("Copy Message", |this, _, cx| this.copy_message(cx)))
            })
            .when(self.can_send && menu.reply_target.is_some(), |menu| {
                menu.child(item("Reply", Self::prepare_reply))
            })
            .when(!self.rows.is_empty(), |menu| {
                menu.child(item("Select All", |this, _, cx| this.select_everything(cx)))
            });
        deferred(
            anchored()
                .position(menu.at)
                .snap_to_window_with_margin(px(8.))
                .child(items),
        )
        .with_priority(1)
    }

    pub fn scroll_to_latest(&mut self, cx: &mut Context<Self>) {
        self.cancel_reveal();
        // A reset is the list's way back to "follow the newest row".
        self.list.reset(self.rows.len());
        self.at_latest = true;
        cx.notify();
    }

    fn visible_reply(&self) -> Option<&ReplyTo> {
        self.reply_to.as_deref().filter(|_| self.can_send)
    }

    fn reply_strip(&self, reply: &ReplyTo, cx: &mut Context<Self>) -> impl IntoElement {
        let quote = quoted_reply(reply);
        let label = if reply.role == "user" {
            "Replying to you".into()
        } else {
            format!("Replying to {}", self.name)
        };
        chrome("composer-reply")
            .w_full()
            .h(REPLY_STRIP_HEIGHT)
            .rounded(px(12.))
            .px(px(12.))
            .gap(px(8.))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .text_size(px(12.))
                    .line_height(px(16.))
                    .child(
                        div()
                            .truncate()
                            .text_color(theme::color(theme::LINK))
                            .child(label),
                    )
                    .child(
                        div()
                            .truncate()
                            .text_color(theme::color(theme::TEXT_MUTED))
                            .child(quote.snippet),
                    ),
            )
            .child(
                div()
                    .id("cancel-reply")
                    .size(px(28.))
                    .flex_none()
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded_full()
                    .cursor_pointer()
                    .hover(|button| button.bg(theme::color(theme::CHROME_SELECTED)))
                    .child(icon("x", 15., theme::TEXT_MUTED))
                    .on_click(cx.listener(|this, _, window, cx| {
                        this.reply_to = None;
                        window.focus(&this.input.focus_handle(cx), cx);
                        cx.notify();
                    })),
            )
    }

    fn attachment_strip(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let chips = self.attachments.iter().enumerate().map(|(index, picked)| {
            let preview = match &picked.picture {
                Some(picture) => img(ImageSource::Image(picture.clone()))
                    .size(px(28.))
                    .rounded(px(6.))
                    .object_fit(ObjectFit::Cover)
                    .into_any_element(),
                None => div()
                    .size(px(28.))
                    .rounded(px(6.))
                    .bg(theme::alpha(0xffffff, 0.08))
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(icon("file-text", 15., theme::TEXT_MUTED))
                    .into_any_element(),
            };
            let labels = div()
                .min_w_0()
                .flex()
                .flex_col()
                .child(
                    div()
                        .truncate()
                        .text_size(px(12.))
                        .line_height(px(15.))
                        .child(picked.file.name().to_owned()),
                )
                .when(picked.picture.is_none(), |labels| {
                    labels.child(
                        div()
                            .truncate()
                            .text_size(px(10.))
                            .line_height(px(13.))
                            .text_color(theme::color(theme::TEXT_MUTED))
                            .child(picked.detail.clone()),
                    )
                });
            div()
                .id(("attachment", index))
                .flex_shrink()
                .min_w(px(100.))
                .max_w(px(190.))
                .h(px(36.))
                .pl(px(4.))
                .pr(px(4.))
                .gap(px(6.))
                .flex()
                .items_center()
                .rounded(px(10.))
                .bg(theme::color(theme::CHROME_SELECTED))
                .child(div().flex_none().child(preview))
                .child(labels)
                .child(
                    div()
                        .id(("remove-attachment", index))
                        .debug_selector(move || format!("remove-attachment-{index}"))
                        .size(px(22.))
                        .flex_none()
                        .flex()
                        .items_center()
                        .justify_center()
                        .rounded_full()
                        .cursor_pointer()
                        .child(icon("x", 12., theme::TEXT_MUTED))
                        .on_click(cx.listener(move |this, _, _, cx| this.remove_file(index, cx))),
                )
        });
        chrome("composer-attachments")
            .w_full()
            .h(REPLY_STRIP_HEIGHT)
            .rounded(px(12.))
            .px(px(8.))
            .gap(px(6.))
            .justify_start()
            .children(
                self.attachment_notice
                    .clone()
                    .or_else(|| self.reading_file.then(|| "Reading files…".into()))
                    .map(|notice| {
                        div()
                            .max_w(px(220.))
                            .min_w_0()
                            .truncate()
                            .text_size(px(12.))
                            .text_color(theme::color(theme::TEXT_MUTED))
                            .child(notice)
                    }),
            )
            .child(
                div()
                    .id("attachment-chips")
                    .debug_selector(|| "attachment-chips".into())
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .overflow_x_scroll()
                    .children(chips),
            )
    }

    fn bottom_bar(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let has_text = !self.input.read(cx).is_empty() || !self.attachments.is_empty();
        let action = div()
            .id("send")
            .size(px(36.))
            .flex_none()
            .rounded_full()
            .bg(theme::color(theme::TEXT))
            .flex()
            .items_center()
            .justify_center();
        let action = if self.reading_file {
            action
                .opacity(0.5)
                .child(icon("arrow-up", 19., theme::CHROME))
        } else if has_text {
            action
                .cursor_pointer()
                .child(icon("arrow-up", 19., theme::CHROME))
                .on_click(cx.listener(|this, _, _, cx| {
                    let input = this.input.clone();
                    this.send(&input, cx);
                }))
        } else {
            action
                .cursor_pointer()
                .child(icon("phone", 17., theme::CHROME))
                .on_click(cx.listener(|_, _, _, cx| cx.emit(ChatEvent::PhoneCalls)))
        };
        let composer = chrome("composer")
            .w_full()
            .h(px(53.))
            .rounded_full()
            .pl(px(15.))
            .pr(px(9.))
            .gap(px(10.))
            .justify_start()
            .child(
                div()
                    .id("attach")
                    .flex_none()
                    .cursor_pointer()
                    .child(icon("plus", 24., theme::TEXT))
                    .on_click(cx.listener(|this, _, _, cx| this.pick_files(cx))),
            )
            .child(self.input.clone())
            .child(icon("mic", 24., theme::TEXT))
            .child(div().w(px(4.)))
            .child(action);

        let composer = if self.can_send {
            composer.into_any_element()
        } else {
            div()
                .h(px(53.))
                .w_full()
                .rounded_full()
                .bg(theme::color(theme::CHROME))
                .flex()
                .items_center()
                .justify_center()
                .text_size(px(13.))
                .text_color(theme::color(theme::TEXT_MUTED))
                .child("Read-only conversation")
                .into_any_element()
        };
        let tab_bar = tab_bar(
            Tab::Chat,
            cx.listener(|_, tab: &Tab, _, cx| cx.emit(ChatEvent::Open(*tab))),
        );

        // The bar takes the mouse, so a press on it is not a press in the conversation under it.
        div()
            .absolute()
            .bottom_0()
            .left_0()
            .right_0()
            .occlude()
            .flex()
            .justify_center()
            .child(
                div()
                    .w_full()
                    .max_w(theme::COLUMN_MAX)
                    .flex()
                    .flex_col()
                    .items_center()
                    .gap(BOTTOM_BAR_GAP)
                    .pb(px(21.))
                    .children(self.visible_reply().map(|reply| {
                        div()
                            .w_full()
                            .px(px(24.))
                            .child(self.reply_strip(reply, cx))
                    }))
                    .when(self.shows_attachments(), |bar| {
                        bar.child(div().w_full().px(px(24.)).child(self.attachment_strip(cx)))
                    })
                    .child(div().w_full().px(px(24.)).child(composer))
                    .child(
                        div()
                            .w_full()
                            .px(px(20.))
                            .flex()
                            .justify_center()
                            .child(tab_bar),
                    ),
            )
    }
}

const REPLY_STRIP_HEIGHT: Pixels = px(46.);
const BOTTOM_BAR_GAP: Pixels = px(10.);

/// A file waiting in the composer: what is sent, and how its chip shows it.
struct Picked {
    file: AttachmentFile,
    /// The picture itself, when it is one GPUI can draw; HEIC is not.
    picture: Option<Arc<Image>>,
    /// `PDF · 193 B` for a file that is not drawn.
    detail: SharedString,
}

impl Picked {
    fn new(file: AttachmentFile) -> Self {
        let format = match file.mime_type() {
            "image/png" => Some(ImageFormat::Png),
            "image/jpeg" => Some(ImageFormat::Jpeg),
            "image/gif" => Some(ImageFormat::Gif),
            "image/webp" => Some(ImageFormat::Webp),
            _ => None,
        };
        let picture =
            format.map(|format| Arc::new(Image::from_bytes(format, file.bytes().to_vec())));
        let detail = file_detail(&FileMeta {
            name: file.name().to_owned(),
            size: i64::try_from(file.bytes().len()).unwrap_or(i64::MAX),
            pages: None,
        })
        .into();
        Self {
            file,
            picture,
            detail,
        }
    }
}

/// The bar's height with `strips` strips (a reply, the attached files) above the composer.
fn bottom_bar_height(strips: usize) -> Pixels {
    theme::BOTTOM_BAR_HEIGHT + (REPLY_STRIP_HEIGHT + BOTTOM_BAR_GAP) * strips as f32
}

/// Leave a visual gap between the final row and the composer, not a drag dead zone.
fn list_padding(strips: usize) -> (Pixels, Pixels) {
    (theme::HEADER_HEIGHT, bottom_bar_height(strips) + px(16.))
}

fn drag_past_edge(pointer: Pixels, height: Pixels, strips: usize) -> Pixels {
    if pointer < HEADER_SOLID {
        pointer - HEADER_SOLID
    } else {
        (pointer - (height - bottom_bar_height(strips))).max(px(0.))
    }
}

/// Reads a file to attach, checking its size before reading so a huge file is not loaded.
fn read_attachment(path: &std::path::Path) -> Result<AttachmentFile, String> {
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.display().to_string());
    let unreadable = |error: std::io::Error| format!("{name}: {error}");
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    // A dropped FIFO must not wait for a writer just to inspect the opened file.
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(rustix::fs::OFlags::NONBLOCK.bits() as i32);
    }
    let file = options.open(path).map_err(unreadable)?;
    let metadata = file.metadata().map_err(unreadable)?;
    if !metadata.is_file() {
        return Err(format!("{name}: choose a regular file"));
    }
    let len = metadata.len();
    if len > MAX_ATTACHMENT_BYTES as u64 {
        let len = usize::try_from(len).unwrap_or(usize::MAX);
        return Err(AttachmentRejected::TooLarge { name, len }.to_string());
    }
    let mut bytes = Vec::new();
    file.take(MAX_ATTACHMENT_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(unreadable)?;
    AttachmentFile::new(name, bytes).map_err(|rejected| rejected.to_string())
}

impl Focusable for ChatView {
    fn focus_handle(&self, cx: &App) -> FocusHandle {
        if self.can_send {
            self.input.focus_handle(cx)
        } else {
            self.room_focus.clone()
        }
    }
}

impl Render for ChatView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.follow_drag(window);
        let owner = cx.entity().downgrade();
        let on_link: super::select::LinkHandler = std::rc::Rc::new(move |target, _, cx| {
            owner
                .update(cx, |_, cx| cx.emit(ChatEvent::Link(target.to_owned())))
                .ok();
        });
        let (top_padding, bottom_padding) = list_padding(self.strips());
        let messages = list(
            self.list.clone(),
            cx.processor(move |this, index: usize, window: &mut Window, cx| {
                // A task asks for what its card shows when it is first drawn.
                if let RowKind::Part(Part::PhoneTask { path, .. }) = &this.rows[index].kind
                    && this.requested_handoff_cards.insert(path.clone())
                {
                    cx.emit(ChatEvent::LoadHandoffCard(path.clone()));
                }
                let mut row = RowContext::new(
                    window,
                    &this.rows[index],
                    index,
                    &this.selection,
                    on_link.clone(),
                    this.pictures.read(cx),
                );
                row.marked = this
                    .found
                    .as_ref()
                    .is_some_and(|found| found.contains(&index));
                row.handoff_cards = Some(&this.handoff_cards);
                row.avatar = this.avatar.clone();
                render_row(&row)
            }),
        )
        .size_full()
        .pt(top_padding)
        .pb(bottom_padding);

        let to_latest = div()
            .absolute()
            .bottom(bottom_padding - px(7.))
            .left_0()
            .right_0()
            .flex()
            .justify_center()
            .child(
                div()
                    .w_full()
                    .max_w(theme::COLUMN_MAX)
                    .px(px(12.))
                    .flex()
                    .justify_end()
                    .child(
                        chrome("to-latest")
                            .size(px(34.))
                            .rounded_full()
                            .cursor_pointer()
                            .child(icon("chevron-down", 21., theme::TEXT))
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(|this, _, _, cx| this.scroll_to_latest(cx)),
                            ),
                    ),
            );

        div()
            .size_full()
            .relative()
            .track_focus(&self.room_focus)
            .key_context("Chat")
            .bg(theme::color(theme::PAGE))
            .text_color(theme::color(theme::TEXT))
            .font_family(theme::FONT)
            .text_size(theme::BODY)
            .line_height(theme::BODY_LINE)
            .on_action(cx.listener(|this, _: &Copy, _, cx| this.copy_selection(cx)))
            .on_action(cx.listener(|this, _: &SelectAll, _, cx| this.select_everything(cx)))
            .on_action(cx.listener(|_, _: &Find, _, cx| cx.emit(ChatEvent::Search)))
            .on_action(cx.listener(|this, _: &Cancel, _, cx| this.cancel(cx)))
            .on_drop(cx.listener(|this, dropped: &ExternalPaths, _, cx| {
                this.add_files(dropped.paths().to_vec(), cx)
            }))
            .child(
                div()
                    .size_full()
                    .flex()
                    .justify_center()
                    .on_mouse_down(MouseButton::Left, cx.listener(Self::press))
                    .on_mouse_down(MouseButton::Right, cx.listener(Self::open_menu))
                    .on_mouse_up(MouseButton::Left, cx.listener(Self::release))
                    .on_mouse_up_out(MouseButton::Left, cx.listener(Self::release))
                    .child(
                        div()
                            .h_full()
                            .w_full()
                            .max_w(theme::COLUMN_MAX)
                            .child(messages),
                    ),
            )
            .child(header_cover())
            .child(tab_header_with_task(
                self.name.clone(),
                self.avatar.clone(),
                self.active_task
                    .as_ref()
                    .map(|title| header_task_title(title, window)),
                cx.listener(|_, _, _, cx| cx.emit(ChatEvent::Menu)),
                cx.listener(|_, _, _, cx| cx.emit(ChatEvent::Invite)),
                true,
            ))
            .when(!self.at_latest, |screen| screen.child(to_latest))
            .child(self.bottom_bar(cx))
            .children(self.menu.as_ref().map(|menu| self.context_menu(menu, cx)))
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use gpui::{
        Modifiers, ScrollDelta, ScrollWheelEvent, TestAppContext, TouchPhase, VisualTestContext,
        size,
    };

    use super::*;
    use crate::{
        content::RichText,
        model::{Part, RowKind, Side},
    };

    const WIDTH: Pixels = px(440.);
    const HEIGHT: Pixels = px(900.);

    /// A chat window in front, with one bubble per text and the cursor in the composer.
    fn open<'a>(
        cx: &'a mut TestAppContext,
        texts: &[String],
    ) -> (Entity<ChatView>, &'a mut VisualTestContext) {
        cx.update(crate::ui::bind_keys);
        let (view, cx) = cx.add_window_view(|window, cx| {
            let pictures = cx.new(|_| Pictures::default());
            let view = ChatView::new(pictures, cx);
            window.focus(&view.focus_handle(cx), cx);
            window.activate_window();
            view
        });
        cx.simulate_resize(size(WIDTH, HEIGHT));
        let rows = texts
            .iter()
            .map(|text| Row {
                kind: RowKind::Part(Part::Bubble(Arc::new(RichText {
                    text: text.clone(),
                    spans: vec![],
                }))),
                side: Side::Theirs,
                joined_above: false,
                joined_below: false,
                decorations: Default::default(),
            })
            .collect();
        view.update(cx, |view, cx| view.set_rows(rows, cx));
        cx.run_until_parked();
        (view, cx)
    }

    fn copied(cx: &VisualTestContext) -> Option<String> {
        cx.read_from_clipboard().and_then(|item| item.text())
    }

    #[gpui::test]
    fn a_drag_over_the_conversation_is_copied_with_the_keyboard(cx: &mut TestAppContext) {
        let texts = [
            "첫 번째 말".to_owned(),
            "가운데".to_owned(),
            "마지막 말".to_owned(),
        ];
        let (_, cx) = open(cx, &texts);

        // From the top left corner of the conversation to its bottom right one.
        let from = point(px(4.), theme::HEADER_HEIGHT + px(1.));
        let to = point(WIDTH - px(4.), HEIGHT - theme::BOTTOM_BAR_HEIGHT - px(1.));
        cx.simulate_mouse_down(from, MouseButton::Left, Modifiers::none());
        cx.simulate_mouse_move(from, MouseButton::Left, Modifiers::none());
        cx.simulate_mouse_move(to, MouseButton::Left, Modifiers::none());
        cx.simulate_mouse_up(to, MouseButton::Left, Modifiers::none());
        cx.simulate_keystrokes("secondary-c");
        assert_eq!(copied(cx).as_deref(), Some("첫 번째 말\n가운데\n마지막 말"));

        // Moving the pointer after the release changes nothing.
        cx.simulate_mouse_move(from, None, Modifiers::none());
        cx.simulate_keystrokes("secondary-c");
        assert_eq!(copied(cx).as_deref(), Some("첫 번째 말\n가운데\n마지막 말"));

        // A press on empty space drops the selection, so there is nothing to copy.
        cx.write_to_clipboard(ClipboardItem::new_string("before".into()));
        cx.simulate_click(from, Modifiers::none());
        cx.simulate_keystrokes("secondary-c");
        assert_eq!(copied(cx).as_deref(), Some("before"));

        // A press on the header is not a press in the conversation, so a drag from it
        // selects nothing.
        let header = point(px(200.), HEADER_SOLID - px(10.));
        cx.simulate_mouse_down(header, MouseButton::Left, Modifiers::none());
        cx.simulate_mouse_move(to, MouseButton::Left, Modifiers::none());
        cx.simulate_mouse_up(to, MouseButton::Left, Modifiers::none());
        cx.simulate_keystrokes("secondary-c");
        assert_eq!(copied(cx).as_deref(), Some("before"));
    }

    #[gpui::test]
    fn the_conversation_scrolls_both_ways_from_a_message_that_was_opened(cx: &mut TestAppContext) {
        let texts: Vec<String> = (0..300).map(|n| format!("말 {n}")).collect();
        let (view, cx) = open(cx, &texts);
        let top_row = |cx: &mut VisualTestContext| {
            view.read_with(cx, |view, _| view.list.logical_scroll_top().item_ix)
        };
        let wheel = |cx: &mut VisualTestContext, up: f32| {
            cx.simulate_event(ScrollWheelEvent {
                position: point(WIDTH / 2., HEIGHT / 2.),
                delta: ScrollDelta::Pixels(point(px(0.), px(up))),
                modifiers: Modifiers::none(),
                touch_phase: TouchPhase::Moved,
            });
        };

        // A search result opens a message far from the newest one.
        view.update_in(cx, |view, window, cx| view.reveal(100..101, window, cx));
        cx.run_until_parked();
        assert_eq!(top_row(cx), 100);

        // What came before it and what came after are one wheel turn away.
        wheel(cx, 400.);
        let before = top_row(cx);
        assert!(before < 100, "scrolled up to row {before}");
        wheel(cx, -1200.);
        let after = top_row(cx);
        assert!(after > 100, "scrolled down to row {after}");
    }

    #[gpui::test]
    fn activity_and_grouped_appends_keep_selection_and_search_position(cx: &mut TestAppContext) {
        let (view, cx) = open(cx, &[]);
        let now = Local::now();
        let messages: Vec<_> = (1..=200)
            .map(|seq| crate::convert::outgoing(seq.to_string(), "hello", seq, seq as f64))
            .collect();
        let suffix_at = messages.len() - 2;
        let prefix = &messages[..suffix_at];
        let mut starts = Vec::new();
        view.update_in(cx, |view, window, cx| {
            view.project_rows(0, &mut starts, None, prefix, now, cx);
            view.selection.borrow_mut().select_all(&view.rows);
            view.reveal(starts[35]..starts[36], window, cx);
        });
        cx.run_until_parked();
        let selected = view.read_with(cx, |view, _| view.selection.borrow().text(&view.rows));
        assert!(selected.is_some());
        let top = view.read_with(cx, |view, _| view.list.logical_scroll_top().item_ix);
        let found = starts[35]..starts[36];
        view.update(cx, |view, cx| {
            for activity in [Some(None), Some(Some("Working".into())), None, Some(None)] {
                view.set_activity(activity, cx);
                assert_eq!(view.selection.borrow().text(&view.rows), selected);
                assert_eq!(view.found, Some(found.clone()));
                assert_eq!(view.list.item_count(), view.rows.len());
                assert_eq!(view.list.logical_scroll_top().item_ix, top);
            }
            let boundary = *starts.last().unwrap();
            assert!(!view.rows[boundary].joined_below);
            view.project_rows(
                boundary + 1,
                &mut starts,
                prefix.last(),
                &messages[suffix_at..],
                now,
                cx,
            );
            assert!(view.rows[boundary].joined_below);
            assert_eq!(view.selection.borrow().text(&view.rows), selected);
            assert_eq!(view.found, Some(found));
            assert_eq!(view.list.logical_scroll_top().item_ix, top);
            assert_eq!(view.list.item_count(), view.rows.len());
            let (full_rows, full_starts) = crate::model::build_rows(&messages, Some(None), now);
            assert_eq!(view.rows, full_rows);
            assert_eq!(starts, full_starts);
        });
    }

    #[gpui::test]
    fn decorations_keep_the_scrollback_anchor_and_body_selection(cx: &mut TestAppContext) {
        use crate::model::{Quote, ReactionBadge};

        let (view, cx) = open(cx, &[]);
        let now = Local::now();
        let mut messages: Vec<_> = (1..=200)
            .map(|seq| crate::convert::outgoing(seq.to_string(), "본문", seq, seq as f64))
            .collect();
        let mut starts = Vec::new();
        view.update_in(cx, |view, window, cx| {
            view.project_rows(0, &mut starts, None, &messages, now, cx);
            view.selection.borrow_mut().select_all(&view.rows);
            let selected = view.selection.borrow().text(&view.rows).unwrap();
            let found = starts[100]..starts[101];
            view.reveal(found.clone(), window, cx);
            let top = ListOffset {
                item_ix: found.start,
                offset_in_item: px(6.),
            };
            view.list.scroll_to(top);

            let changed = 10;
            let start = starts[changed];
            starts.truncate(changed);
            messages[changed].decorations.reactions = Some(
                vec![ReactionBadge {
                    emoji: "👍".into(),
                    count: 2,
                }]
                .into(),
            );
            messages[100].decorations.quote = Some(Arc::new(Quote {
                author: Some("User"),
                snippet: "quoted words".into(),
            }));
            view.project_rows(
                start,
                &mut starts,
                Some(&messages[changed - 1]),
                &messages[changed..],
                now,
                cx,
            );

            let projected_top = view.list.logical_scroll_top();
            assert_eq!(projected_top.item_ix, top.item_ix);
            assert_eq!(projected_top.offset_in_item, top.offset_in_item);
            assert_eq!(view.found, Some(found));
            assert_eq!(view.selection.borrow().text(&view.rows), Some(selected));
            let (expected, expected_starts) = crate::model::build_rows(&messages, None, now);
            assert_eq!(view.rows, expected);
            assert_eq!(starts, expected_starts);
            assert_eq!(view.list.item_count(), view.rows.len());
        });
    }

    #[gpui::test]
    fn replacing_revealed_content_invalidates_the_deferred_scroll(cx: &mut TestAppContext) {
        let texts: Vec<_> = (0..200).map(|n| format!("Row {n}")).collect();
        let (view, cx) = open(cx, &texts);
        view.update_in(cx, |view, window, cx| {
            view.reveal(100..101, window, cx);
            let generation = view.reveal_generation;
            let mut rows = view.rows.clone();
            rows[100].kind = RowKind::Part(Part::Bubble(Arc::new(RichText {
                text: "Replacement".into(),
                spans: vec![],
            })));
            view.set_rows(rows, cx);
            assert!(view.found.is_none());
            assert_ne!(view.reveal_generation, generation);
        });
    }

    #[gpui::test]
    fn select_all_copies_rows_that_were_never_drawn(cx: &mut TestAppContext) {
        let texts: Vec<String> = (0..300).map(|n| format!("말 {n}")).collect();
        let (_, cx) = open(cx, &texts);

        // The composer is empty, so Select All means the conversation.
        cx.simulate_keystrokes("secondary-a secondary-c");
        assert_eq!(copied(cx), Some(texts.join("\n")));

        // With text in the composer it means that text, and the conversation lets go of its own.
        cx.simulate_input("hello");
        cx.simulate_keystrokes("secondary-a secondary-c");
        assert_eq!(copied(cx).as_deref(), Some("hello"));
    }

    #[gpui::test]
    fn a_right_click_offers_the_message_under_it_and_select_all(cx: &mut TestAppContext) {
        let texts: Vec<String> = (0..60).map(|n| format!("말 {n}")).collect();
        let (_, cx) = open(cx, &texts);

        // Rows fill the window, so its middle is on one of them. The first item is Copy Message.
        let at = point(px(60.), HEIGHT / 2.);
        let first_item = at + point(px(20.), px(20.));
        cx.simulate_mouse_down(at, MouseButton::Right, Modifiers::none());
        cx.simulate_mouse_up(at, MouseButton::Right, Modifiers::none());
        cx.simulate_click(first_item, Modifiers::none());
        let message = copied(cx).expect("Copy Message copies");
        assert!(texts.contains(&message), "copied {message:?}");

        // The second item is Select All, after which Copy comes first.
        cx.simulate_mouse_down(at, MouseButton::Right, Modifiers::none());
        cx.simulate_mouse_up(at, MouseButton::Right, Modifiers::none());
        cx.simulate_click(first_item + point(px(0.), px(30.)), Modifiers::none());
        cx.simulate_mouse_down(at, MouseButton::Right, Modifiers::none());
        cx.simulate_mouse_up(at, MouseButton::Right, Modifiers::none());
        cx.simulate_click(first_item, Modifiers::none());
        assert_eq!(copied(cx), Some(texts.join("\n")));
    }

    #[gpui::test]
    fn file_and_room_cards_dispatch_links_and_still_copy_their_labels(cx: &mut TestAppContext) {
        use crate::model::{Attachment, Files};
        use std::{cell::RefCell, rc::Rc};
        let (view, cx) = open(cx, &[]);
        let links = Rc::new(RefCell::new(Vec::<String>::new()));
        cx.update(|_, cx| {
            let links = links.clone();
            cx.subscribe(&view, move |_, event, _| {
                if let ChatEvent::Link(target) = event {
                    links.borrow_mut().push(target.clone());
                }
            })
            .detach();
        });
        let file = Attachment {
            path: "attachments/2026-01-01/report.pdf".into(),
            seq: 1,
            at: 1.,
            name: "Sample report.pdf".into(),
            detail: "PDF · 4 pages".into(),
            kind: AttachmentKind::File,
        };
        let row = |part| Row {
            kind: RowKind::Part(part),
            side: Side::Theirs,
            joined_above: false,
            joined_below: false,
            decorations: Default::default(),
        };
        view.update(cx, |view, cx| {
            view.set_rows(
                vec![row(Part::Files(Arc::new(Files { items: vec![file] })))],
                cx,
            )
        });
        // The only row is bottom-aligned immediately above the composer's reserved space.
        let at = point(px(60.), HEIGHT - theme::BOTTOM_BAR_HEIGHT - px(35.));
        cx.simulate_click(at, Modifiers::none());
        assert_eq!(
            *links.borrow(),
            ["attachment:attachments/2026-01-01/report.pdf"]
        );
        cx.simulate_keystrokes("secondary-a secondary-c");
        assert_eq!(
            copied(cx).as_deref(),
            Some("Sample report.pdf\nPDF · 4 pages")
        );

        view.update(cx, |view, cx| {
            view.set_rows(
                vec![row(Part::RoomLink {
                    room_id: "11111111-1111-4111-8111-111111111111".into(),
                    label: "Sample room".into(),
                    picture: String::new(),
                })],
                cx,
            )
        });
        cx.simulate_click(at, Modifiers::none());
        assert!(
            links
                .borrow()
                .last()
                .unwrap()
                .starts_with("pickle://chat?room_id=")
        );
        cx.simulate_keystrokes("secondary-a secondary-c");
        assert_eq!(copied(cx).as_deref(), Some("Sample room"));
    }

    #[gpui::test]
    fn a_phone_card_asks_for_its_call_once_and_opens_the_task(cx: &mut TestAppContext) {
        use std::{cell::RefCell, rc::Rc};
        let (view, cx) = open(cx, &[]);
        let events = Rc::new(RefCell::new(Vec::<String>::new()));
        cx.update(|_, cx| {
            let events = events.clone();
            cx.subscribe(&view, move |_, event, _| match event {
                ChatEvent::LoadHandoffCard(path) => {
                    events.borrow_mut().push(format!("load {path}"))
                }
                ChatEvent::Link(target) => events.borrow_mut().push(format!("open {target}")),
                _ => {}
            })
            .detach();
        });
        let rows = || {
            vec![Row {
                kind: RowKind::Part(Part::PhoneTask {
                    title: "📞 Sample call".into(),
                    path: "handoffs/sample-task".into(),
                }),
                side: Side::Theirs,
                joined_above: false,
                joined_below: false,
                decorations: Default::default(),
            }]
        };
        view.update(cx, |view, cx| view.set_rows(rows(), cx));
        cx.run_until_parked();
        assert_eq!(*events.borrow(), ["load handoffs/sample-task"]);
        // Until a call is known the task is a note like any other task: a click opens nothing.
        let note = point(px(60.), HEIGHT - theme::BOTTOM_BAR_HEIGHT - px(35.));
        cx.simulate_click(note, Modifiers::none());
        assert_eq!(events.borrow().len(), 1);

        // The call arrives, a newer reading of it follows, and the card is drawn again.
        let call = |live: bool| -> PhoneCallTranscript {
            serde_json::from_value(serde_json::json!({
                "kind": "phone_call", "call_id": "sample-call", "title": "Sample call",
                "subtitle_lead": "with ", "counterpart_label": "someone", "subtitle_tail": "",
                "started_label": "Today", "live": live, "hangup_requested": false,
                "footer": "", "duration_s": 5,
                "lines": [{
                    "id": "1", "line_id": "1", "speaker": "them", "text": "Hello",
                    "joins_previous": false, "joins_next": false,
                }],
            }))
            .unwrap()
        };
        view.update(cx, |view, cx| {
            view.set_handoff_card(
                "handoffs/sample-task".into(),
                HandoffCard::Phone(call(true)),
                cx,
            );
            view.refresh_phone_card(&call(false), cx);
            assert!(matches!(
                &view.handoff_cards["handoffs/sample-task"],
                HandoffCard::Phone(call) if !call.live
            ));
            // A reading of another call changes no card.
            let mut other = call(true);
            other.call_id = "another-call".into();
            view.refresh_phone_card(&other, cx);
            assert!(matches!(
                &view.handoff_cards["handoffs/sample-task"],
                HandoffCard::Phone(call) if !call.live
            ));
        });
        cx.run_until_parked();
        assert_eq!(events.borrow().len(), 1, "a drawn card is asked for once");

        // The only row is bottom-aligned immediately above the composer's reserved space.
        let at = point(px(60.), HEIGHT - theme::BOTTOM_BAR_HEIGHT - px(60.));
        cx.simulate_click(at, Modifiers::none());
        assert_eq!(
            events.borrow().last().map(String::as_str),
            Some("open handoff:handoffs/sample-task")
        );
    }

    #[test]
    fn dragging_into_the_reply_strip_crosses_the_scroll_edge() {
        let pointer = HEIGHT - theme::BOTTOM_BAR_HEIGHT - REPLY_STRIP_HEIGHT / 2.;
        assert_eq!(drag_past_edge(pointer, HEIGHT, 0), px(0.));
        assert!(drag_past_edge(pointer, HEIGHT, 1) > px(0.));

        let just_above = HEIGHT - bottom_bar_height(1) - px(1.);
        assert_eq!(drag_past_edge(just_above, HEIGHT, 1), px(0.));
    }

    #[gpui::test]
    fn reply_menu_keeps_custom_draft_and_sends_the_selected_bubble(cx: &mut TestAppContext) {
        use std::{cell::RefCell, rc::Rc};
        let (view, cx) = open(cx, &[]);
        let sent = Rc::new(RefCell::new(Vec::new()));
        cx.update(|_, cx| {
            let sent = sent.clone();
            cx.subscribe(&view, move |_, event, _| {
                if let ChatEvent::Send { text, reply_to, .. } = event {
                    sent.borrow_mut().push((text.clone(), reply_to.clone()));
                }
            })
            .detach();
        });
        let item = serde_json::from_value(serde_json::json!({
            "id": "sample", "role": "assistant", "seq": 10, "at": 1.,
            "text": "<bubble>First</bubble><bubble>Second</bubble>"
        }))
        .unwrap();
        let message = crate::convert::message(&item, None);
        let (rows, starts) = crate::model::build_rows(&[message], None, Local::now());
        view.update(cx, |view, cx| view.set_rows(rows, cx));
        let select_reply = |cx: &mut gpui::VisualTestContext| {
            view.update_in(cx, |view, window, cx| {
                view.selection.borrow_mut().set_context_row(starts[0] + 1);
                view.open_menu(
                    &MouseDownEvent {
                        button: MouseButton::Right,
                        position: point(px(60.), HEIGHT / 2.),
                        ..Default::default()
                    },
                    window,
                    cx,
                );
            });
            cx.run_until_parked();
            let bounds = cx
                .debug_bounds("chat-menu-Reply")
                .expect("Reply action is visible");
            cx.simulate_click(bounds.center(), Modifiers::none());
        };
        select_reply(cx);
        cx.simulate_keystrokes("enter");
        assert!(sent.borrow().is_empty());
        view.read_with(cx, |view, _| {
            assert_eq!(view.visible_reply().unwrap().part, 1)
        });
        cx.simulate_input("synthetic followup");
        cx.simulate_keystrokes("enter");
        let events = sent.borrow();
        let (text, reply) = &events[0];
        assert_eq!(text, "synthetic followup");
        let reply = reply.as_ref().unwrap();
        assert_eq!(
            (reply.target_id.as_str(), reply.part, reply.text.as_str()),
            ("sample", 1, "Second")
        );
        drop(events);
        view.read_with(cx, |view, _| assert!(view.visible_reply().is_none()));

        select_reply(cx);
        cx.simulate_input("preserve me");
        cx.simulate_keystrokes("escape");
        view.read_with(cx, |view, cx| {
            assert!(view.visible_reply().is_none());
            assert_eq!(view.draft(cx), "preserve me");
        });
        select_reply(cx);
        view.update(cx, |view, cx| view.switch_room(true, "other draft", cx));
        view.read_with(cx, |view, _| assert!(view.visible_reply().is_none()));
    }

    #[gpui::test]
    fn an_observer_composer_does_not_send_or_consume_its_draft(cx: &mut TestAppContext) {
        use std::{cell::Cell, rc::Rc};
        let (view, cx) = open(cx, &[]);
        let sent = Rc::new(Cell::new(false));
        cx.update(|_, cx| {
            let sent = sent.clone();
            cx.subscribe(&view, move |_, event, _| {
                if matches!(event, ChatEvent::Send { .. }) {
                    sent.set(true);
                }
            })
            .detach();
        });
        view.update(cx, |view, cx| {
            view.switch_room(false, "draft", cx);
            let input = view.input.clone();
            view.send(&input, cx);
        });
        assert!(!sent.get());
        view.read_with(cx, |view, cx| assert_eq!(view.draft(cx), "draft"));
    }

    #[gpui::test]
    fn all_picked_files_can_be_reached_and_removed(cx: &mut TestAppContext) {
        let (view, cx) = open(cx, &[]);
        view.update(cx, |view, cx| {
            view.attachments = (0..MAX_ATTACHMENTS)
                .map(|index| {
                    Picked::new(
                        AttachmentFile::new(format!("report-{index}.pdf"), vec![1]).unwrap(),
                    )
                })
                .collect();
            cx.notify();
        });
        cx.run_until_parked();
        let strip = cx.debug_bounds("attachment-chips").unwrap();
        cx.simulate_event(ScrollWheelEvent {
            position: strip.center(),
            delta: ScrollDelta::Pixels(point(px(-3000.), px(0.))),
            modifiers: Modifiers::none(),
            touch_phase: TouchPhase::Moved,
        });
        cx.run_until_parked();
        let last = cx.debug_bounds("remove-attachment-9").unwrap().center();
        assert!(strip.contains(&last));
        cx.simulate_click(last, Modifiers::none());
        view.read_with(cx, |view, _| {
            assert_eq!(view.attachments.len(), MAX_ATTACHMENTS - 1);
            assert!(
                view.attachments
                    .iter()
                    .all(|entry| entry.file.name() != "report-9.pdf")
            );
        });
    }

    #[gpui::test]
    fn picked_files_are_checked_and_sent_with_the_text(cx: &mut TestAppContext) {
        use std::{cell::RefCell, rc::Rc};
        let dir = std::env::temp_dir().join(format!("openpickle-attach-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let note = dir.join("메모.txt");
        let photo = dir.join("photo.gif");
        let program = dir.join("tool.exe");
        std::fs::write(&note, "hello").unwrap();
        // A one-pixel GIF: the background read now lets the preview render before sending.
        std::fs::write(&photo, b"GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;").unwrap();
        std::fs::write(&program, "x").unwrap();

        let (view, cx) = open(cx, &[]);
        let sent = Rc::new(RefCell::new(Vec::new()));
        cx.update(|_, cx| {
            let sent = sent.clone();
            cx.subscribe(&view, move |_, event, _| {
                if let ChatEvent::Send { text, files, .. } = event {
                    let names: Vec<String> = files.iter().map(|f| f.name().to_owned()).collect();
                    sent.borrow_mut().push((text.clone(), names));
                }
            })
            .detach();
        });
        view.update(cx, |view, cx| {
            view.switch_room(true, "이거 봐줘", cx);
            view.add_files(vec![note.clone(), program.clone(), note.clone()], cx);
            let input = view.input.clone();
            view.send(&input, cx);
            assert_eq!(view.draft(cx), "이거 봐줘");
        });
        cx.run_until_parked();
        view.update(cx, |view, cx| {
            let names: Vec<&str> = view
                .attachments
                .iter()
                .map(|picked| picked.file.name())
                .collect();
            assert_eq!(names, ["메모.txt"]);
            assert!(view.attachments[0].picture.is_none());
            assert_eq!(view.attachments[0].detail.as_ref(), "TXT · 5 B");
            assert_eq!(
                view.attachment_notice
                    .as_ref()
                    .map(|notice| notice.as_ref()),
                Some("tool.exe: this file type cannot be attached")
            );
            assert_eq!(view.strips(), 1);
            let input = view.input.clone();
            view.send(&input, cx);
            assert_eq!(view.strips(), 0);
            view.add_files(vec![photo.clone()], cx);
        });
        cx.run_until_parked();
        view.update(cx, |view, cx| {
            assert!(view.attachments[0].picture.is_some());
            let input = view.input.clone();
            view.send(&input, cx);
        });
        view.update(cx, |view, cx| {
            view.add_files(vec![note.clone(), photo.clone()], cx);
            view.switch_room(true, "new room", cx);
        });
        cx.run_until_parked();
        view.read_with(cx, |view, cx| {
            assert!(view.attachments.is_empty());
            assert!(!view.reading_file);
            assert_eq!(view.draft(cx), "new room");
        });
        assert_eq!(
            *sent.borrow(),
            [
                ("이거 봐줘".to_owned(), vec!["메모.txt".to_owned()]),
                (String::new(), vec!["photo.gif".to_owned()]),
            ]
        );
        std::fs::remove_dir_all(dir).unwrap();
    }
}
