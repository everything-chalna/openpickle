// Wire types of the Pickle character API (https://character-api-prod.picklemem.com).
//
// Every type here was read off real traffic of the iOS app (build 202611071128, version 1.1.19)
// and, for room history, off live responses.
// Field names stay in the server's snake_case so that a response can be passed through untouched.
// A string union that ends in `(string & {})` lists the values seen in traffic; other values exist.

type Open<T extends string> = T | (string & {});

export interface StatusOk {
  status: "ok";
}

/** The answer to `uploadAttachment`. */
export interface AttachmentUploaded {
  status: "ok";
  /** The attachment path a message refers to: `attachments/<day>/<name>-<id>.<ext>`. */
  ref: string;
}

export interface ApiErrorBody {
  /** Machine-readable reason, e.g. `location_disabled`, or `token_expired` (seen on a live probe). */
  detail: string;
}

// ---- Account and session ----

export interface Onboarding {
  region_name: string;
  region_waitlist_joined: boolean;
  region_waitlist_phone: string;
  region_waitlist_place: string;
  invite_waitlist_joined: boolean;
  character_named: boolean;
  character_name: string;
  display_name: string;
  profile_avatar_present: boolean;
  suspension_reason: string;
  /** `YYYY-MM-DD` */
  birthday: string;
  consented: boolean;
  consent_marketing: boolean;
  consent_screen_recorded: boolean;
  jaum_glyph: string;
  location_terms_consented: boolean;
  location_terms_withdrawn: boolean;
  model_training_consented: boolean;
  model_training_consent_recorded: boolean;
  name_suggestions: { name: string }[];
}

export interface AccountState {
  user_id: string;
  account_lineage: number;
  account_rev: number;
  entry: Open<"session">;
  onboarding: Onboarding;
  character_room_id: string;
}

export interface RegisterResponse extends AccountState {
  market: Open<"kr">;
  registered: boolean;
}

export interface SessionRequest {
  bgm_library: string[];
  app_version: string;
  /** Hash of the UI vocabulary the app holds; also sent as `X-Pickle-Vocabulary`. */
  vocabulary: string;
  rig_ready: boolean;
  client_connect_id: string;
  /** The app sends `none` when it does not need a LiveKit room joined right away. */
  room_demand: Open<"none">;
  platform: Open<"ios" | "android">;
  app_build: string;
  device_memory_bytes: number;
  establishment_aware: boolean;
  world_ready: boolean;
}

export interface Plan {
  id: Open<"free" | "plus" | "pool20" | "pool50" | "pool100" | "pool200">;
  label: string;
  rank: number;
  credits: number;
  credits_text: string;
  weekly_credits: number;
  weekly_credits_text: string;
  product_ids: string[];
  offered: boolean;
  upgrade_rank: number;
  upgrade_label: string;
  owned_product_id: string;
  owned_price_text: string;
  owned_period_unit: string;
}

export interface CreditUsage {
  allowance: number;
  used: number;
  remaining: number;
  bonus: number;
  exhausted: boolean;
  /** ISO 8601 */
  reset_at: string;
  ticket_credits: number;
  tickets: number;
  tickets_by_kind: Record<string, number>;
  ticket_auto_use: boolean;
  period: Open<"day">;
  balance: number;
  credit_auto_use: boolean;
  auto_use_order: Open<"credits_first">;
  ticket_order: Open<"half_first">;
  credit_spending: boolean;
}

export interface LevelMilestone {
  level: number;
  amount: number;
  full_size: boolean;
}

export interface JellyRewards {
  /** `YYYY-MM-DD` */
  day: string;
  checkin_available: boolean;
  checkin_amount: number;
  talk_seconds: number;
  talk_milestones: unknown[];
  talk_claimable: number;
  friends_reward_day: string;
  notices: unknown[];
  purchase_granted: boolean;
  level_milestones: LevelMilestone[];
  next_level_reward_level: number;
  next_level_reward_amount: number;
}

export interface CharacterStatus {
  color_combo_id: string;
  level: number;
  xp: number;
  xp_next: number;
  /** 0..1 */
  satiety: number;
  portrait_redraw_due: boolean;
  body_color: string;
  line_id: string;
  body_hex: string;
  line_hex: string;
  energy_pct: number;
  energy_exhausted: boolean;
  jelly_count: number;
  jelly_checkin_available: boolean;
  jelly_checkin_amount: number;
  jelly_notice_kind: string;
  jelly_notice_amount: number;
  level_milestones: LevelMilestone[];
  next_level_reward_level: number;
  next_level_reward_amount: number;
}

export interface PortraitReferenceView {
  yaw_deg: number;
  pitch_deg: number;
  /** Face-rig channel values keyed by `<bone>.<property>.<axis>`. */
  channels: Record<string, number>;
}

/**
 * `POST /api/session`. The response carries about 100 keys, most of them client
 * configuration for the 3D world; the ones a client is likely to use are typed.
 */
export interface SessionResponse extends AccountState {
  /** LiveKit room name, `character_prod_user_<user_id>`. */
  room: string;
  livekit_url: string;
  /** LiveKit access token (HS256, about 6 hours). Also the bearer for `POST /api/telemetry`. */
  token: string;
  participant_identity: string;
  session_id: string;
  tester_eligible: boolean;
  admin_eligible: boolean;
  ios_min_build: string;
  android_min_build: string;
  plan: Plan["id"];
  plan_rank: number;
  plans: { items: Plan[]; by_id: Record<string, Plan>; max_rank: number };
  credits: CreditUsage & {
    invite_reward: number;
    friends_reward: number;
    invite_code_claimable: boolean;
    friends_reward_claimable: boolean;
    allowance_free: number;
    allowance_plus: number;
  };
  jelly_count: number;
  jelly_rewards: JellyRewards;
  character_name: string;
  character_status: CharacterStatus;
  character_voice: string;
  character_avatar_url: string;
  market: Open<"kr">;
  display_name: string;
  handle: string;
  profile_avatar_url: string;
  profile_url: string;
  flags: Record<string, boolean>;
  seen_flags: string[];
  legal_documents: {
    document: string;
    name: string;
    version: string;
    url: string;
    updated: boolean;
    kind: string | null;
    reconsent_required: boolean;
    listed: boolean;
  }[];
  [key: string]: unknown;
}

export interface PhoneCodeRequested {
  /** Names the texted code in `POST /api/login-sessions`. */
  pending_id: string;
  /** Seconds the code stays valid. */
  expires_in: number;
}

export interface LoginSessionRefresh {
  /** The new access token, valid for 5 minutes. */
  login_session_jwt: string;
  /** When the login session ends (7 days after the refresh), ISO 8601. */
  expires_at: string;
  /** The next refresh token. The one that was sent is spent. */
  login_session_token: string;
}

export interface LoginSessionIssued extends LoginSessionRefresh {
  status: Open<"issued">;
  user_id: string;
}

export type KakaoLoginOutcome = LoginSessionIssued | {
  status: "phone_verification_required";
  identity_ticket: string;
};

// ---- Profile and character ----

export interface Profile {
  kind: "profile";
  display_name: string;
  handle: string;
  phone_text: string;
  /** `MM/DD/YYYY` */
  birthday_text: string;
  birthday_month: string;
  birthday_day: string;
  birthday_year: string;
  avatar_url: string;
  profile_url: string;
  phone_dial_code: string;
  phone_country_flag: string;
  phone_region: string;
  model_training_consented: boolean;
}

export interface Character {
  name: string;
  voice: string;
  avatar_url: string;
  status: CharacterStatus;
  map_visibility: Open<"everyone" | "friends">;
  roam_radius_m: number;
  roam_radius_mi: number;
  outing_radius_m: number;
  portrait_reference_views: PortraitReferenceView[];
  body_kind: Open<"jaum" | "critter">;
  jaum_glyph: string;
  jaum_material: string;
  jaum_color: string;
  solid_color: string;
  /** `null` for jaum characters (`body_kind` is `jaum`); set for critters. */
  critter_species_name: string | null;
  /** ISO 8601. `null` for jaum characters; set for critters. */
  critter_drawn_at: string | null;
  jars_remaining: number;
  jaum_portrait_version: number;
}

// ---- Rooms and chat ----

export interface UserSummary {
  user_id: string;
  handle: string;
  display_name: string;
  avatar_url: string;
  character_avatar_url: string;
  character_name: string;
}

export type RoomKind = Open<"character" | "character_pair">;

export interface Room {
  room_id: string;
  kind: RoomKind;
  title: string;
  /** `null` for the room with your own character. */
  peer: UserSummary | null;
  member_count: number;
  last_seq: number;
  read_seq: number;
  role: Open<"member">;
  /** ISO 8601 */
  last_event_at: string;
  /** True for rooms you only watch, such as your character talking with a friend's character. */
  observer: boolean;
  unread: number;
  muted: boolean;
  pinned_at: string | null;
  peer_read_seq: number | null;
  peer_read_at: string | null;
  peer_joined_at: string | null;
  request_id: string;
  request_role: Open<"" | "requester" | "target">;
  extra_conversation_unread: boolean;
  log_epoch: string;
  projection_version: number;
}

export interface SyncResponse {
  rooms: Room[];
  rev: number;
}

export interface Reaction {
  seq: number;
  /** `client_msg_id` / message id the reaction is attached to. */
  target_id: string;
  part: number;
  actor: Open<"assistant">;
  emoji: string;
  /** Unix seconds */
  at: number;
}

export interface ProfileCard {
  user_id: string;
  handle: string;
  display_name: string;
  character_name: string;
  avatar_url: string;
  character_avatar_url: string;
}

/** A quoted message part. */
export interface ReplyTo {
  target_id: string;
  part: number;
  text: string;
  role: string;
  kind?: string;
  path?: string;
}

/** A stored room message. Optional fields appear only on some messages. */
export interface HistoryItem {
  role: Open<"user" | "assistant" | "agent_request" | "subagent">;
  /** Your messages use the `client_msg_id` they were sent with. */
  id: string;
  /** Character replies wrap each chat bubble in `<bubble>…</bubble>`; the text may use Markdown. */
  text?: string;
  /** Unix seconds */
  at: number;
  seq: number;
  channel?: Open<"chat" | "voice">;
  /** Offsets of the message parts. Reactions and replies point at a part with `part`. */
  parts?: number[];
  /** In rooms between characters: whether your character wrote it. */
  mine?: boolean;
  /** A question the character asks you (`agent_request`), answered through a card. */
  request?: {
    kind: Open<"choice" | "card" | "otp">;
    question?: string;
    options?: { id: string; label: string }[];
    /** One image per option, by index; `null` for an option without a picture. */
    images?: (string | null)[];
    recommended?: number;
    service?: string;
  };
  state?: Open<"pending">;
  context?: { kind: Open<"offer" | "button">; id: string; quote?: string; button_index?: number };
  reply_to?: ReplyTo | null;
  path?: string;
  title?: string;
  /** Attachment paths (`attachments/<date>/<file>`). */
  attachments?: string[];
  /** Image path to URL. */
  inline_images?: Record<string, string>;
  image_meta?: Record<string, { w: number; h: number; blurhash: string }>;
  /**
   * Document paths of a message you sent. The server also appends `[file attached: <path>]` to the
   * message text for each.
   */
  files?: string[];
  /** File path to URL. */
  inline_files?: Record<string, string>;
  file_meta?: Record<string, { name: string; size: number; pages?: number }>;
  /** `pickle://` link to its label. */
  app_references?: Record<string, string>;
  app_reference_cards?: Record<
    string,
    {
      kind: string;
      user_id?: string;
      profile?: ProfileCard;
      room_kind?: string;
      members?: (ProfileCard & { kind: string })[];
    }
  >;
  notice?: {
    event: string;
    catalog_id: string;
    ticket_fraction_pct: number;
    tickets_remaining: number;
    label: string;
    period: string;
  };
}

export interface CardState {
  seq: number;
  /** The `agent_request` message the state belongs to. */
  id: string;
  state: string;
  option_id?: string;
}

/** `GET /api/rooms/{room}/history`: the newest messages, each with its reactions inline. */
export interface HistoryWindow {
  v: 1;
  messages: (HistoryItem & { reactions?: Omit<Reaction, "seq" | "target_id">[] })[];
  reactions: Reaction[];
  card_states: CardState[];
  window_max_seq: number;
  head_seq: number;
  log_epoch: string;
  projection_version: number;
  read_seq: number;
}

export interface HistoryDelta {
  v: 1;
  items: HistoryItem[];
  reactions: Reaction[];
  card_states: CardState[];
  next_after: number;
  has_more: boolean;
  head_seq: number;
  log_epoch: string;
  projection_version: number;
  read_seq: number;
}

/** `GET /api/rooms/{room}/history/page`: messages before a sequence number, oldest first. */
export interface HistoryPage {
  v: 1;
  messages: HistoryItem[];
  reactions: Reaction[];
  card_states: CardState[];
  has_more: boolean;
  /** The `before_seq` of the next older page: the oldest `seq` in this page while `has_more`. */
  next_before: number;
}

/** What a message was sent from. Only `offer` (`id` = `offer_id`) was seen in send captures. */
export interface MessageContext {
  id: string;
  kind: Open<"offer">;
  quote?: string;
  button_index?: number;
}

export interface SendMessageResponse {
  status: "ok";
  responder: Open<"chat">;
  /** `null` in every observed response; a number is assumed possible. */
  seq: number | null;
}

// ---- Phone calls ----

export interface PhoneCallLine {
  id: string;
  line_id: string;
  speaker: Open<"me" | "them">;
  text: string;
  /** Keypad input represented by this line, when present. */
  keys?: string;
  joins_previous: boolean;
  joins_next: boolean;
}

/** `GET /api/phone-calls/{call_id}`: call state and the transcript collected so far. */
export interface PhoneCallTranscript {
  kind: "phone_call";
  call_id: string;
  title: string;
  subtitle_lead: string;
  counterpart_label: string;
  subtitle_tail: string;
  started_label: string;
  live: boolean;
  hangup_requested: boolean;
  footer: string;
  lines: PhoneCallLine[];
  started_at_epoch_ms?: number;
  answered_at_epoch_ms?: number;
  ended_at_epoch_ms?: number;
  duration_s?: number;
  outcome?: string;
}

export interface EndPhoneCallOptions {
  /** Defaults to a new random UUID. Reuse an id when retrying the same action. */
  actionId?: string;
  inCall?: boolean;
}

// ---- Social ----

export interface Friend extends UserSummary {
  character_level?: number;
  /** ISO 8601 */
  since: string;
  relation_label: string;
  speech_style: string;
}

export interface FriendRequest extends UserSummary {
  /** ISO 8601 */
  requested_at: string;
}

export interface InviteMember {
  user: UserSummary & { character_level: number; joined_at: string };
  joined_at: string;
}

export interface SocialScopes {
  friends: { friends: Friend[]; birthdays_this_week: unknown[]; friends_reward_granted: boolean };
  /** `incoming` was empty in the studied traffic. */
  requests: { incoming: unknown[]; outgoing: FriendRequest[] };
  /** Empty in the studied traffic. */
  blocked: { blocked: unknown[] };
  invite: {
    invite_only: boolean;
    url: string;
    code: string;
    invites_used: number;
    invites_total: number;
    signups: InviteMember[];
    inviters: InviteMember[];
  };
  activity: { unread: number };
}

export type SocialScope = keyof SocialScopes;

/** Each scope is answered on its own, with its own HTTP-like status. */
export interface SocialSnapshot<S extends SocialScope = SocialScope> {
  v: 1;
  scopes: { [K in S]: { status: number; data: SocialScopes[K] } };
}

// ---- Screens (server-driven UI data) ----

export interface HandoffItem {
  name: string;
  title: string;
  state: Open<"done" | "canceled" | "running" | "planned">;
  /** Present on completed and older entries; active entries may use the log and phone fields. */
  subtitle?: string;
  requested_at_epoch_ms: number;
  finished_at_epoch_ms?: number;
  result_text?: string;
  time_text: string;
  latest_log_text?: string;
  latest_log_kind?: string;
  phone_call_id?: string;
  phone_status_text?: string;
  phone_answered_at_epoch_ms?: number;
}

export interface HandoffsScreen {
  kind: "list";
  items: HandoffItem[];
  handoff_estimate_pct: number;
  status_subtitle?: string;
  active_items: HandoffItem[];
  recent_items: HandoffItem[];
  active_count: number;
  recent_count: number;
  sections: { key: string; date_label: string; items: HandoffItem[] }[];
}

export interface HandoffPlanBlock {
  /** `prose` in the captured response; other block types remain readable. */
  type: Open<"prose">;
  markdown?: string;
}

export interface HandoffLogEntry {
  /** `report`, `page`, `shell`, …; the server may add kinds without a client update. */
  type: Open<"report" | "start" | "page" | "shell" | "web" | "browser">;
  text?: string;
}

export interface HandoffLogNode {
  kind: Open<"report" | "start" | "page" | "shell" | "web" | "browser">;
  text?: string;
}

/** `GET /api/screens/handoff?name=`: one task's plan and progress log. */
export interface HandoffScreen {
  kind: Open<"handoff">;
  state: Open<"done" | "canceled" | "running" | "planned">;
  title: string;
  requested_at_epoch_ms: number;
  latest_log_text?: string;
  latest_log_kind?: string;
  handoff_estimate_pct?: number;
  plan_blocks: HandoffPlanBlock[];
  log_entries: HandoffLogEntry[];
  log_nodes: HandoffLogNode[];
}

export interface ExtraConversation {
  /** `<kind>:<id>`, e.g. `phone:<call_id>`. */
  id: string;
  kind: Open<"phone" | "clone">;
  title: string;
  subtitle: string;
  /** ISO 8601 */
  at: string;
  date_label: string;
  room_id: string;
  call_id: string;
  unread: boolean;
  first_seq?: number;
}

export interface ExtraConversationsScreen {
  kind: "extra-conversations";
  items: ExtraConversation[];
  counterpart_name: string;
}

export interface RoulettePromoScreen {
  kind: "roulette-promo";
  enabled: boolean;
  announce: boolean;
}

/** A run of a search snippet; `match` marks the runs that matched the query. */
export interface MessageSearchSegment {
  text: string;
  match: boolean;
}

export interface MessageSearchItem {
  /** `<kind>:<seq>`, e.g. `chat:42`. */
  id: string;
  /** `chat` in every observed result; `call_id` and `line_id` suggest call results too. */
  kind: Open<"chat">;
  /** The snippet around the match, cut with `…`, in matching and non-matching runs. */
  segments: MessageSearchSegment[];
  label: string;
  /** e.g. `Nov 16` */
  date_label: string;
  /** Empty for messages in the chat with your character. */
  room_id: string;
  call_id: string;
  seq: number;
  line_id: string;
}

export interface MessageSearchScreen {
  kind: "message-search";
  items: MessageSearchItem[];
}

/** The life areas Explore groups offers by, in the order of `ExploreSectionsScreen.areas`. */
export type OfferArea = Open<"money" | "shopping" | "health" | "people" | "work" | "travel" | "home" | "fun">;

/** Something the character offers to do for you, shown on the Explore screen. */
export interface Offer {
  offer_id: string;
  title: string;
  detail: string;
  /** The message the app sends to the character when the offer is tapped. */
  cta_label: string;
  /** URL of a PNG icon. */
  icon_image: string;
  /** SF Symbol name, one per area, e.g. `banknote` for `money`. */
  icon_symbol: string;
  area: OfferArea;
  /** e.g. `1,234 people asked for this`; empty on a few offers. */
  accepted_users_label: string;
  /** What the character will do, in order; often empty. */
  steps: string[];
  /** Usually `[area]`. */
  areas: OfferArea[];
}

export interface ExploreSection {
  /** e.g. `popular`, `money_back`, `travel` */
  section_id: string;
  title: string;
  /** Every offer of the section. The app shows `preview_count` of them before it is expanded. */
  items: Offer[];
  preview_count: number;
  expand_count: number;
  /** The areas of the section's offers. */
  areas: OfferArea[];
}

export interface ExploreSectionsScreen {
  kind: "explore-sections";
  areas: OfferArea[];
  /** The offers of the `popular` section. */
  popular_ids: string[];
  sections: ExploreSection[];
  /** The offers past each section's preview, each once. */
  more_items: (Offer & { section_id: string })[];
  /** Every offer once, in the server's ranking, without `steps`. */
  ranked_items: (Omit<Offer, "steps"> & { section_id: string })[];
}

/** Screen kinds whose `/api/screens/<kind>` response was present in traffic. */
export interface KnownScreens {
  handoffs: HandoffsScreen;
  "extra-conversations": ExtraConversationsScreen;
  "roulette-promo": RoulettePromoScreen;
  "message-search": MessageSearchScreen;
  "explore-sections": ExploreSectionsScreen;
}

// ---- Device ----

export type PermissionSource = Open<
  | "apple-calendar"
  | "apple-music"
  | "contacts"
  | "finance"
  | "location"
  | "location_background"
  | "notifications"
  | "photos"
  | "reminders"
  | "screen-time"
  | "steps"
>;

export type PermissionState = Open<
  "granted" | "available" | "needs_permission" | "undetermined" | "pending_entitlement"
>;

export interface PermissionSnapshot {
  source: PermissionSource;
  state: PermissionState;
  /** ISO 8601 without fractional seconds, e.g. `2026-11-16T10:14:36Z`. */
  reported_at: string;
}

// ---- UI definitions ----

/** `GET /api/ui-definitions`: the server-driven UI bundle (about 2 MB). */
export interface UiDefinitions {
  tokens: Record<string, unknown>;
  styles: Record<string, unknown>;
  motion: Record<string, unknown>;
  navigation: Record<string, unknown>;
  components: Record<string, unknown>;
  screens: Record<string, unknown>;
  /** Example data for each screen data kind, shaped like the live responses. */
  samples: Record<string, unknown>;
  /** The JavaScript program that runs the end-to-end credential protocol on device. */
  secure_program: { source: string; signatures: Record<string, string>; release: Record<string, unknown> };
  strings: Record<string, { hash: string }>;
  assets_base_url: string;
  [key: string]: unknown;
}

// ---- Secure (enclave credential protocol) ----

/** A signed statement: base64url JSON `body` and its signature. */
export interface SignedStatement {
  body: string;
  sig: string;
}

export interface SecureAccount {
  key: { key_id: string };
  user_id: string;
}

export interface EnclaveNode {
  v: 1;
  platform: Open<"nitro">;
  /** Base64url COSE_Sign1 AWS Nitro attestation document. */
  document: string;
  node: string;
  challenge: string;
  release: string;
  challenge_statement: SignedStatement;
  pod: number;
}

export interface LogNodeSummary {
  node: string;
  release: string;
  live: boolean;
  max_seq: number;
  final_head: SignedStatement | null;
}

export interface SharedLedger {
  ledger: { key_id: string; nonce: string; ct: string; updated_ms: number };
}

export interface LogStoreListingsRequest {
  discovery: boolean;
  nodes: { node: string; key_marker: string; version_id_marker: string | null }[];
}

export interface LogStoreListing {
  prefix: string;
  /** Presigned S3 `ListObjectVersions` URL, valid for about 5 minutes. */
  list_url: string;
  delimiter: string;
}

export interface LogStoreListings {
  bucket: string;
  region: string;
  expires_ms: number;
  discovery: LogStoreListing;
  nodes: (LogStoreListing & { node: string })[];
}
