/**
 * Channel adapter interface.
 *
 * Each messaging platform (Telegram, Slack, Web) implements this interface.
 * The core engine consumes IncomingMessage and produces OutgoingMessage —
 * adapters handle platform-specific formatting and delivery.
 */

// ── Incoming ───────────────────────────────────────────────────

export type IncomingFile = {
  url: string
  mimeType: string
  name: string
  /**
   * File size in bytes when the webhook payload carries it. Album members
   * carry their own size because the merged message clears the single-media
   * `mediaSizeBytes` — without this, a route's over-limit guard cannot see an
   * oversized file inside an album and would attempt a doomed download.
   */
  sizeBytes?: number
}

export type IncomingMessage = {
  userId: string
  /** Human-readable sender name when the platform provides one (WhatsApp
   * pushName, WeChat sender name, Telegram/Slack display name). Stored as
   * the archive's `sender_display` so the agent can search by name, not
   * only by the opaque userId. */
  senderDisplay?: string
  channelId: string
  messageId?: string
  text: string
  /** Exact normalized text from a directly authored Telegram group post.
   * Absent for forwards, quotes, interactive answers and media. */
  telegramAuthoredText?: string
  /** The sender's own plain Telegram text, including explicit replies. Excludes any quoted body. */
  telegramDecisionText?: string
  mediaUrl?: string
  mediaType?: 'photo' | 'document' | 'voice' | 'audio' | 'video'
  /** Mime hint when known from the webhook payload (e.g. Telegram document.mime_type). */
  mediaMime?: string
  /** Original file name when known from the webhook payload (e.g. Telegram document.file_name). */
  mediaName?: string
  /** Audio/video duration in seconds when the webhook payload carries it (voice/audio/video). Drives the recording duration surcharge. */
  mediaDurationSec?: number
  /** File size in bytes when the webhook payload carries it. Used to refuse files over the channel's download limit before attempting a doomed download. */
  mediaSizeBytes?: number
  /**
   * Platform-local durable archive asset. Channel routes set this only after
   * bytes have been staged and fingerprinted; provider URLs/base64 never enter
   * the archive outbox.
   */
  archiveMediaRef?: {
    assetId: string
    sha256: string
    filename: string
    mime: string
    sizeBytes: number
  }
  /** Explicit terminal acquisition failure when provider media could not be stored. */
  archiveMediaAvailability?: 'missing' | 'failed'
  files?: IncomingFile[]
  replyToMessageId?: string
  isEdit?: boolean
  isGroupChat: boolean
  isMentioned?: boolean
  /**
   * The bot was NOT addressed in this group message, but the message carried
   * media the brain can file (document / audio / video — photos are outside
   * the intake's scope and keep the historical drop). Routes must capture that
   * media and must NOT run a query-loop turn or answer conversationally.
   *
   * Why this exists: the group mention gate used to `return null` here, which
   * made "someone else's chit-chat, ignore" and "a user handed me four files
   * with no caption" the same outcome — a silent drop with no log, no counter,
   * and no way for the user to tell a lost file from one never sent. Media
   * presence is now resolved BEFORE the gate so the two cases can take
   * different exits. See docs/architecture/channels/adapter-pattern.md →
   * "Unaddressed group media".
   */
  captureOnly?: boolean
  timestamp: number
  raw: unknown
}

// ── Outgoing ───────────────────────────────────────────────────

/** Callback data is opaque transport data. replyText is an optional core-recognized
 * text reply token; without it the visible label is offered as the reply. */
export type OutgoingAction =
  | { kind?: 'callback'; id: string; label: string; data: string; replyText?: string }
  | { kind: 'web_app'; label: string; url: string }

/**
 * An outbound file attachment. Bytes are resolved from storage at delivery
 * time by the channel pipeline (`FilesApi.readBytes`) — adapters receive
 * ready-to-send data and never touch GCS. See
 * docs/architecture/channels/adapter-pattern.md → "Outbound documents".
 */
export type OutgoingDocument = {
  /** User-visible filename, e.g. "q1-recap.md". */
  filename: string
  mime: string
  /** Raw file bytes. */
  data: Uint8Array
  /** Telegram caption / Slack file title. Plain text. */
  caption?: string
}

export type OutgoingMessage = {
  text: string
  /** Provisional status UI which may be edited/deleted; exclude from durable reply recording. */
  ephemeral?: boolean
  /** Telegram: plain-text details in a collapsed-by-default, expandable quote. */
  collapsibleDetails?: string
  /** Telegram: keep each provider effect in the exact addressed topic. */
  telegramDispatch?: TelegramDispatchScope
  format?: 'plain' | 'markdown'
  images?: Array<{ url: string; caption?: string }>
  /**
   * File attachments delivered after the text chunks. A per-document
   * delivery failure must NOT fail the send — the adapter sends a short
   * plain-text notice instead (the reply text already landed).
   */
  documents?: OutgoingDocument[]
  actions?: OutgoingAction[]
}

export type TelegramDispatchScope = {
  assertCurrent?: () => Promise<void>
  /** Revalidate independently protected source data after a failed provider attempt. */
  assertRetryCurrent?: () => Promise<void>
}

// ── Adapter interface ──────────────────────────────────────────

export type ChannelAdapter = {
  type: string
  maxMessageLength: number
  supportsMarkdown: boolean
  supportsMessageEdit: boolean
  drainDelayMs: number

  parseIncoming(webhookPayload: unknown): IncomingMessage | null
  deduplicateId(webhookPayload: unknown): string | null

  sendMessage(channelId: string, response: OutgoingMessage, opts?: { threadTs?: string }): Promise<string>
  editMessage(channelId: string, messageId: string, response: OutgoingMessage, opts?: { threadTs?: string }): Promise<void>
  sendTypingIndicator(channelId: string): Promise<void>
  sendStatus(channelId: string, status: string, opts?: { threadTs?: string; messageId?: string; telegramDispatch?: TelegramDispatchScope }): Promise<string>
  /** Clear any platform-native status indicator (e.g. Slack assistant thread status). */
  clearStatus?(channelId: string, opts?: { messageId?: string }): Promise<void>
  reactToMessage?(channelId: string, messageId: string, emoji: string): Promise<void>
  /** Delete a message. Non-critical — may fail for old messages (>48h on Telegram). */
  deleteMessage?(channelId: string, messageId: string): Promise<void>
  /**
   * Pin a message in the chat. Present on platforms that support pinning
   * (Telegram today). `silent` suppresses the "X pinned a message" broadcast
   * that Telegram emits by default — useful for notices whose point is
   * visibility, not a fresh ping.
   */
  pinMessage?(channelId: string, messageId: string, opts?: { silent?: boolean }): Promise<void>
  /** Unpin a message. Best-effort — swallow errors. */
  unpinMessage?(channelId: string, messageId: string): Promise<void>
}
