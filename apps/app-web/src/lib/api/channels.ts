import { publicRuntimeConfig } from "@/lib/runtime-public-config";
/**
 * SDK for the Studio → Channels surface (app-web).
 *
 * Ported from `apps/web/src/lib/api/channels.ts` as part of the app
 * consolidation (docs/architecture/features/doc.md §9 #5, CHUNK 4).
 * Identical wire contract — workspace-owned channels (the workspace-channels
 * model): list a workspace's channels, edit clearance / capabilities / status,
 * and wire per-surface assistant routing. Backed by the
 * `/api/workspaces/:workspaceId/channels` routes. See
 * docs/architecture/channels/adapter-pattern.md.
 *
 * Kept as its own file (not imported from apps/web), same convention as
 * `lib/api/views.ts` / `lib/api/studio.ts`.
 *
 * [COMP:app-web/channels-sdk]
 */

import { authFetch } from "@/lib/auth-fetch";

export const API_URL = publicRuntimeConfig().apiUrl ?? "http://localhost:4000";

export type ChannelType =
  | "telegram"
  | "slack"
  | "whatsapp"
  | "discord"
  | "email"
  | "msteams"
  | "wechat"
  | "custom"
  | "feishu";
export type ChannelClearance = "public" | "internal" | "confidential";
export type ChannelCapability = "chat" | "broadcast" | "ingest";
type ChannelStatus = "active" | "revoked" | "invalid";
export type ChannelModelAlias = "standard" | "pro" | "max";
export type UserAccessMode =
  | "allow_all"
  | "allowlist"
  | "blocklist"
  | "group_members";

/** A provider chat the bot has seen - feeds destination and ingest pickers. */
export type SeenChat = {
  chatId: string;
  chatTitle: string | null;
  chatType?: "p2p" | "group";
  isForum: boolean;
  topics: { topicId: number; name: string | null; lastSeenAt: string }[];
  lastSeenAt: string;
};

/** A per-chat / per-topic flip of the `requireMention` default (Telegram). */
export type RequireMentionOverride = { chatId: string; topicId?: number | null };

/** Admin-approved destination policy. Approval metadata is server-owned. */
export type DeliveryAudienceBindingInput = {
  channelId: string;
  audienceType: "individual" | "group";
  clearance: ChannelClearance;
  /** Telegram groups and topics only. Send null to restore inheritance from the reply limit. */
  inputClearance?: ChannelClearance | null;
  compartments: string[];
  projectIds: string[];
  recipientUserId?: string | null;
  expiresAt?: string | null;
  /** Group only: no Team/Project cap, so connected tools are available there. */
  companyWide?: boolean;
};
export type DeliveryAudienceBinding = DeliveryAudienceBindingInput & {
  version: 1;
  recipientUserId: string | null;
  expiresAt: string | null;
  approvedByUserId: string;
  approvedAt: string;
};

/**
 * Per-integration behavior config - the `channel_integrations.config` JSONB.
 * Mirrors `ChannelIntegrationConfig` in packages/api. Not every field applies
 * to every channel: `replyInThread` applies to Slack and Feishu, while topic
 * fields inside `seenChats` are Telegram-only.
 */
export type ChannelIntegrationConfig = {
  replyInThread?: boolean;
  ackReaction?: string;
  requireMention?: boolean;
  /** Feishu/Lark: expose the routed assistant's enabled connector tools. */
  allowAssistantConnectorTools?: boolean;
  requireMentionOverrides?: RequireMentionOverride[];
  /** Webhook-populated, read-only — never sent in a config PATCH. */
  seenChats?: SeenChat[];
  /** Owner/admin-approved external destinations for restricted replies. */
  deliveryAudienceBindings?: DeliveryAudienceBinding[];
  /** Feishu/Lark passive-ingest security allowlist. Dedicated admin API only. */
  ambientIngestChatIds?: string[];
  userAccessMode?: UserAccessMode;
  allowedUserIds?: string[];
  /** WhatsApp Cloud public business number used for wa.me chat links. */
  whatsappDisplayPhoneNumber?: string;
  /** Allow every participant to invoke the assistant in Cloud API-created groups. */
  whatsappCloudAllowAllGroupMembers?: boolean;
  /** Telegram BYO: allow explicitly listed DM guests to use enabled connectors. */
  allowGuestConnectorTools?: boolean;
  /** Telegram BYO: numeric allowlist entries become revocable workspace members. */
  allowTrustedGuestFullAccess?: boolean;
  blockedUserIds?: string[];
};

/** The fields a config PATCH may set — server-owned fields are stripped. */
export type ChannelConfigPatch = Partial<
  Omit<
    ChannelIntegrationConfig,
    "seenChats" | "ambientIngestChatIds" | "deliveryAudienceBindings" | "whatsappDisplayPhoneNumber"
  >
> & { deliveryAudienceBindings?: DeliveryAudienceBindingInput[] };

export type Channel = {
  id: string;
  workspaceId: string;
  channelType: ChannelType;
  clearance: ChannelClearance;
  enabledCapabilities: ChannelCapability[];
  status: ChannelStatus;
  displayName: string;
  createdAt: string;
  updatedAt: string;
  /** The channel's `channel_integrations` row id — null when it has none. */
  integrationId: string | null;
  /** Transport discriminator for channels with multiple provider paths. */
  integrationProvider?: "cloud_api" | null;
  /** Per-integration behavior config — null when the channel has no integration. */
  config: ChannelIntegrationConfig | null;
};

export type ChannelAssistant = {
  id: string;
  channelId: string;
  assistantId: string;
  /** Slack channel / Telegram chat / WhatsApp chat ID. null = channel default. */
  externalSurfaceId: string | null;
  /**
   * Per-routing model tier (migration 197). The webhook routes use this
   * when picking the LLM for replies on the matched routing row. Defaults
   * to 'standard' for fresh rows; seeded from the connecting assistant's
   * `*_model_alias` on first attach.
   */
  modelAlias: ChannelModelAlias;
  createdAt: string;
};

export async function listChannels(workspaceId: string): Promise<Channel[]> {
  const res = await authFetch(
    `${API_URL}/api/workspaces/${encodeURIComponent(workspaceId)}/channels`,
  );
  if (!res.ok) throw new Error(`Failed to load channels (${res.status})`);
  const data = (await res.json()) as { channels?: Channel[] };
  return Array.isArray(data.channels) ? data.channels : [];
}

export async function updateChannel(
  workspaceId: string,
  channelId: string,
  patch: Partial<
    Pick<Channel, "clearance" | "enabledCapabilities" | "status" | "displayName">
  >,
): Promise<Channel> {
  const res = await authFetch(
    `${API_URL}/api/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    },
  );
  if (!res.ok) {
    // Forward the route's `error` slug (e.g. `clearance_exceeds_member_tier`)
    // so callers can branch on it. Fall back to a status-based message when
    // the body isn't JSON.
    const body = (await res.json().catch(() => ({}))) as {
      error?: string;
      detail?: string;
    };
    throw new Error(body.error ?? `Update failed (${res.status})`);
  }
  const data = (await res.json()) as { channel: Channel };
  return data.channel;
}

/**
 * Update a channel's per-integration behavior config (require-@mention,
 * allow/blocklist, ack reaction, …). Send only the fields being changed —
 * the server merges them into the stored config. Returns the channel with
 * its refreshed `config`.
 */
export class ChannelConfigUpdateError extends Error {
  constructor(readonly status: number, readonly code: string | null, readonly fields: string[]) {
    super(`Config update failed (${status})`);
    this.name = "ChannelConfigUpdateError";
  }
}

export async function updateChannelConfig(
  workspaceId: string,
  channelId: string,
  patch: ChannelConfigPatch,
): Promise<Channel> {
  const res = await authFetch(
    `${API_URL}/api/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/config`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    },
  );
  if (!res.ok) {
    const body = await res.json().catch(() => null) as { error?: unknown; detail?: unknown } | null;
    let fields: string[] = [];
    // Zod's error.message is JSON. Preserve field identifiers, not arbitrary
    // backend prose or rejected values, for localized actionable UI feedback.
    if (typeof body?.detail === "string") {
      try {
        const issues: unknown = JSON.parse(body.detail);
        if (Array.isArray(issues)) fields = issues.flatMap((issue) => {
          if (!issue || !Array.isArray(issue.path)) return [];
          return issue.path.filter((part: unknown): part is string => typeof part === "string");
        });
      } catch { /* Non-validation server detail stays out of caller-facing copy. */ }
    }
    throw new ChannelConfigUpdateError(res.status, typeof body?.error === "string" ? body.error : null, [...new Set(fields)]);
  }
  const data = (await res.json()) as { channel: Channel };
  return data.channel;
}

export type SyncChannelSlashCommandsResult = {
  commandCount: number;
  omittedCount: number;
};

/** Register this workspace's current commands with the channel's chat provider. */
export async function syncChannelSlashCommands(
  workspaceId: string,
  channelId: string,
): Promise<SyncChannelSlashCommandsResult> {
  const res = await authFetch(
    `${API_URL}/api/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/slash-commands/sync`,
    { method: "POST" },
  );
  if (!res.ok) {
    const data = (await res.json().catch(() => null)) as {
      error?: unknown;
      detail?: unknown;
    } | null;
    const detail =
      typeof data?.detail === "string" ? data.detail.trim() : "";
    const error = typeof data?.error === "string" ? data.error.trim() : "";
    throw new Error(
      detail || error || `Slash command sync failed (${res.status})`,
    );
  }

  const data = (await res.json().catch(() => null)) as Partial<
    SyncChannelSlashCommandsResult
  > | null;
  if (
    !data ||
    typeof data.commandCount !== "number" ||
    !Number.isInteger(data.commandCount) ||
    data.commandCount < 0 ||
    typeof data.omittedCount !== "number" ||
    !Number.isInteger(data.omittedCount) ||
    data.omittedCount < 0
  ) {
    throw new Error("Slash command sync returned an invalid response");
  }
  return {
    commandCount: data.commandCount,
    omittedCount: data.omittedCount,
  };
}

/**
 * Disconnect (delete) a channel. Cascades to its `channel_integrations` row
 * and `channel_assistants` routing on the server.
 */
export async function deleteChannel(
  workspaceId: string,
  channelId: string,
): Promise<void> {
  const res = await authFetch(
    `${API_URL}/api/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}`,
    { method: "DELETE" },
  );
  if (!res.ok) throw new Error(`Delete failed (${res.status})`);
}

// ── Workspace-driven channel connect ────────────────────────────

export type ConnectSlackInput = {
  botToken: string;
  signingSecret: string;
  /** Optional — also create a default `channel_assistants` routing row. */
  defaultAssistantId?: string | null;
  displayName?: string;
};

export type ConnectSlackResult = {
  channel: Channel;
  /** True if the connect refreshed credentials on an existing channel. */
  reused: boolean;
  /** Path the user must register in their Slack app's Event Subscriptions. */
  webhookPath: string;
  /** Full URL with hostname when the server knows its public URL. */
  webhookUrl: string | null;
};

/** Create or refresh a Slack channel for a workspace. */
export async function connectSlackChannel(
  workspaceId: string,
  input: ConnectSlackInput,
): Promise<ConnectSlackResult> {
  const res = await authFetch(
    `${API_URL}/api/workspaces/${encodeURIComponent(workspaceId)}/channels/slack`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    },
  );
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as {
      error?: string;
      detail?: string;
    };
    throw new Error(
      data.detail ?? data.error ?? `Slack connect failed (${res.status})`,
    );
  }
  return (await res.json()) as ConnectSlackResult;
}

export type ConnectTelegramInput = {
  botToken: string;
  defaultAssistantId?: string | null;
  displayName?: string;
};

export type ConnectTelegramResult = {
  channel: Channel;
  reused: boolean;
  botUsername: string;
  /** BYO account-pairing code; null when the channel has no default routing. */
  pairingCode: string | null;
  pairingCodeExpiresAt: string | null;
};

/** Create or refresh a Telegram channel for a workspace. Auto-registers the webhook. */
export async function connectTelegramChannel(
  workspaceId: string,
  input: ConnectTelegramInput,
): Promise<ConnectTelegramResult> {
  const res = await authFetch(
    `${API_URL}/api/workspaces/${encodeURIComponent(workspaceId)}/channels/telegram`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    },
  );
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as {
      error?: string;
      detail?: string;
    };
    throw new Error(
      data.detail ?? data.error ?? `Telegram connect failed (${res.status})`,
    );
  }
  return (await res.json()) as ConnectTelegramResult;
}

export type ConnectDiscordInput = {
  botToken: string;
  defaultAssistantId?: string | null;
  displayName?: string;
};
export type ConnectDiscordResult = {
  channel: Channel;
  reused: boolean;
  botUsername: string;
  /** Bot user id == Discord Application id — used to build the server-invite URL. */
  botId: string;
  /**
   * Non-null when the integration was saved but the Gateway connector couldn't
   * open the socket (e.g. connector down). The connector's restoreAll retries
   * on its next boot; the UI surfaces this as a soft warning, not a failure.
   */
  connectorError: string | null;
};

/**
 * Create or refresh a Discord channel for a workspace. Validates the bot token,
 * stores it encrypted, and asks the Gateway connector to open the bot's socket.
 * Receiving is over the connector; sending is API -> Discord REST.
 */
export async function connectDiscordChannel(
  workspaceId: string,
  input: ConnectDiscordInput,
): Promise<ConnectDiscordResult> {
  const res = await authFetch(
    `${API_URL}/api/workspaces/${encodeURIComponent(workspaceId)}/channels/discord`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    },
  );
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as {
      error?: string;
      detail?: string;
    };
    throw new Error(
      data.detail ?? data.error ?? `Discord connect failed (${res.status})`,
    );
  }
  return (await res.json()) as ConnectDiscordResult;
}

export type ConnectFeishuInput = {
  appId: string;
  appSecret: string;
  brand: "feishu" | "lark";
  defaultAssistantId?: string | null;
  displayName?: string;
};

export type ConnectFeishuResult = {
  channel: Channel;
  reused: boolean;
  botOpenId: string;
  botName: string;
  brand: "feishu" | "lark";
  connectorError: string | null;
};

/** Connect a tenant-owned Feishu or Lark enterprise app. */
export async function connectFeishuChannel(
  workspaceId: string,
  input: ConnectFeishuInput,
): Promise<ConnectFeishuResult> {
  const res = await authFetch(
    `${API_URL}/api/workspaces/${encodeURIComponent(workspaceId)}/channels/feishu`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    },
  );
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as {
      error?: string;
      detail?: string;
    };
    throw new Error(
      data.detail ?? data.error ?? `Feishu/Lark connect failed (${res.status})`,
    );
  }
  return (await res.json()) as ConnectFeishuResult;
}

export type ConnectMsTeamsInput = {
  appId: string;
  appPassword: string;
  tenantId: string;
  defaultAssistantId?: string | null;
  displayName?: string;
};
export type ConnectMsTeamsResult = {
  channel: Channel;
  reused: boolean;
  /** Messaging-endpoint path the operator pastes into their Azure Bot. */
  webhookPath: string;
  webhookUrl: string | null;
};

/**
 * Create or refresh a Microsoft Teams channel for a workspace. Validates the
 * Azure Bot credentials by minting a Bot Connector token, stores them
 * encrypted, and returns the messaging-endpoint URL to register on the bot.
 */
export async function connectMsTeamsChannel(
  workspaceId: string,
  input: ConnectMsTeamsInput,
): Promise<ConnectMsTeamsResult> {
  const res = await authFetch(
    `${API_URL}/api/workspaces/${encodeURIComponent(workspaceId)}/channels/msteams`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    },
  );
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as {
      error?: string;
      detail?: string;
    };
    throw new Error(
      data.detail ?? data.error ?? `Teams connect failed (${res.status})`,
    );
  }
  return (await res.json()) as ConnectMsTeamsResult;
}

export type ConnectWhatsAppCloudInput = {
  accessToken: string;
  appSecret: string;
  verifyToken?: string;
  phoneNumberId: string;
  wabaId: string;
  graphApiVersion?: string;
  defaultAssistantId?: string | null;
  displayName?: string;
};

export type ConnectWhatsAppCloudResult = {
  channel: Channel;
  reused: boolean;
  displayPhoneNumber: string;
  webhookPath: string;
  webhookUrl: string | null;
  verifyToken: string;
};

export type WhatsAppCloudGroup = {
  id: string;
  requestId: string | null;
  providerGroupId: string | null;
  subject: string;
  inviteLink: string | null;
  status: "creating" | "active" | "failed";
  error: string | null;
  createdAt: string;
};

function whatsappCloudGroupsUrl(workspaceId: string, channelId: string): string {
  return `${API_URL}/api/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/whatsapp-cloud/groups`;
}

export async function listWhatsAppCloudGroups(
  workspaceId: string,
  channelId: string,
): Promise<WhatsAppCloudGroup[]> {
  const res = await authFetch(whatsappCloudGroupsUrl(workspaceId, channelId));
  if (!res.ok) throw new Error(`Failed to load WhatsApp groups (${res.status})`);
  const data = (await res.json()) as { groups?: WhatsAppCloudGroup[] };
  return Array.isArray(data.groups) ? data.groups : [];
}

export async function createWhatsAppCloudGroup(
  workspaceId: string,
  channelId: string,
  subject: string,
): Promise<WhatsAppCloudGroup> {
  const res = await authFetch(whatsappCloudGroupsUrl(workspaceId, channelId), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ subject }),
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as {
      error?: string;
      detail?: string;
    };
    throw new Error(data.detail ?? data.error ?? `Group creation failed (${res.status})`);
  }
  const data = (await res.json()) as WhatsAppCloudGroup | { group: WhatsAppCloudGroup };
  return "group" in data ? data.group : data;
}

/** Connect an official Meta WhatsApp Cloud API phone number. */
export async function connectWhatsAppCloudChannel(
  workspaceId: string,
  input: ConnectWhatsAppCloudInput,
): Promise<ConnectWhatsAppCloudResult> {
  const res = await authFetch(
    `${API_URL}/api/workspaces/${encodeURIComponent(workspaceId)}/channels/whatsapp-cloud`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    },
  );
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string; detail?: string };
    throw new Error(data.detail ?? data.error ?? `WhatsApp connect failed (${res.status})`);
  }
  return (await res.json()) as ConnectWhatsAppCloudResult;
}

// ── WeChat — QR pairing (poll-based) ────────────────────────────

export type WechatPairingMode = "self" | "admin_prepare";

export type WechatPairingStatus = {
  status:
    | "qr"
    | "scanned"
    | "need_verifycode"
    | "verify_code_rejected"
    | "confirmed"
    | "already_bound"
    | "expired"
    | "error"
    | "connected";
  mode?: WechatPairingMode;
  /** URL to render as a QR code; refreshes in place when iLink expires one. */
  qrcodeUrl?: string | null;
  error?: string | null;
  /** Present once finalized (status = connected). */
  channelId?: string;
  identity?: "linked" | "unlinked";
  /** Soft warning: saved, but the long-poll didn't open yet. */
  connectorError?: string | null;
};

export type WechatFinalizeResult = {
  status: "connected";
  mode: WechatPairingMode;
  channelId: string;
  reused: boolean;
  identity: "linked" | "unlinked";
  connectorError: string | null;
};

/** A typed pairing refusal (`binding_conflict`, `other_workspace`, ...). */
export class WechatPairingError extends Error {
  constructor(readonly code: string, readonly status: number) {
    super(code);
    this.name = "WechatPairingError";
  }
}

/**
 * Start a WeChat QR pairing session. `self` (Connect my WeChat) links the
 * scanning WeChat account to the signed-in account at finalize;
 * `admin_prepare` (owners/admins) saves an unlinked connection for a staff
 * member. Poll `getWechatPairingStatus` until `confirmed`, then the person
 * explicitly confirms with `finalizeWechatPairing`. iLink may demand a
 * pairing code mid-flow (`need_verifycode`): submit it via
 * `submitWechatVerifyCode`.
 */
export async function startWechatPairing(
  workspaceId: string,
  input: { mode: WechatPairingMode; defaultAssistantId?: string | null },
): Promise<{ pairingId: string; qrcodeUrl: string; mode: WechatPairingMode }> {
  const res = await authFetch(
    `${API_URL}/api/workspaces/${encodeURIComponent(workspaceId)}/channels/wechat/pairing`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    },
  );
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as {
      error?: string;
      code?: string;
    };
    throw new WechatPairingError(data.code ?? data.error ?? "pairing_failed", res.status);
  }
  return (await res.json()) as { pairingId: string; qrcodeUrl: string; mode: WechatPairingMode };
}

/** The creator's explicit confirmation: the one call that saves anything. */
export async function finalizeWechatPairing(
  workspaceId: string,
  pairingId: string,
): Promise<WechatFinalizeResult> {
  const res = await authFetch(
    `${API_URL}/api/workspaces/${encodeURIComponent(workspaceId)}/channels/wechat/pairing/${encodeURIComponent(pairingId)}/finalize`,
    { method: "POST" },
  );
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new WechatPairingError(data.error ?? "finalize_failed", res.status);
  }
  return (await res.json()) as WechatFinalizeResult;
}

/** Owner/admin: revoke a WeChat connection's staff binding. Assigns nobody. */
export async function revokeWechatChannelBinding(
  workspaceId: string,
  channelId: string,
): Promise<boolean> {
  const res = await authFetch(
    `${API_URL}/api/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/wechat/binding`,
    { method: "DELETE" },
  );
  return res.ok;
}

export type WechatTransportStatus = "polling" | "paused" | "stopped" | "not_running" | "unavailable";

/** Owner/admin: the connector loop's coarse state for one WeChat channel. */
export async function getWechatTransportStatus(
  workspaceId: string,
  channelId: string,
): Promise<WechatTransportStatus | null> {
  try {
    const res = await authFetch(
      `${API_URL}/api/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/wechat/transport`,
    );
    if (!res.ok) return null;
    return ((await res.json()) as { status: WechatTransportStatus }).status;
  } catch {
    return null;
  }
}

/** The link an admin shares so a staff member can link a prepared connection. */
export function wechatPreparedLink(origin: string, workspaceId: string, channelId: string): string {
  return `${origin}/w/${encodeURIComponent(workspaceId)}/studio/channels?channel=${encodeURIComponent(channelId)}`;
}

export async function getWechatPairingStatus(
  workspaceId: string,
  pairingId: string,
): Promise<WechatPairingStatus> {
  const res = await authFetch(
    `${API_URL}/api/workspaces/${encodeURIComponent(workspaceId)}/channels/wechat/pairing/${encodeURIComponent(pairingId)}`,
  );
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error ?? `WeChat pairing status failed (${res.status})`);
  }
  return (await res.json()) as WechatPairingStatus;
}

export async function submitWechatVerifyCode(
  workspaceId: string,
  pairingId: string,
  code: string,
): Promise<void> {
  const res = await authFetch(
    `${API_URL}/api/workspaces/${encodeURIComponent(workspaceId)}/channels/wechat/pairing/${encodeURIComponent(pairingId)}/verify-code`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code }),
    },
  );
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error ?? `Code submit failed (${res.status})`);
  }
}

// ── Custom channels — operator-run bridge ───────────────────────
// docs/architecture/channels/custom-channel.md → "Workspace-facing routes".

type CustomChannelStatus =
  | "connecting"
  | "needs_action"
  | "connected"
  | "disconnected"
  | "error";

type CustomChannelAction =
  | { kind: "qr"; imageDataUrl?: string; url?: string; text?: string; expiresAt?: string }
  | { kind: "input"; prompt: string; inputKind: "numeric" | "text"; requestId: string }
  | { kind: "confirm_on_device"; message: string };

/** The last state the bridge published, plus the API's liveness view of it. */
export type CustomChannelState = {
  status: CustomChannelStatus;
  message?: string | null;
  accountLabel?: string | null;
  action?: CustomChannelAction | null;
  bridgeVersion?: string | null;
  lastSeenAt: string | null;
  /** Derived server-side from `lastSeenAt` (90 s). A stale bridge is offline whatever it last said. */
  online: boolean;
  outboxDepth: number;
};

/** What a bridge needs to boot: the token is returned ONCE, only its hash is stored. */
export type ConnectCustomChannelResult = { channel: Channel; bridgeToken: string };

/** Path (relative to the API origin) a bridge for this channel talks to. */
export function customChannelBridgePath(channelId: string): string {
  return `/bridge/v1/channels/${encodeURIComponent(channelId)}`;
}

export async function connectCustomChannel(
  workspaceId: string,
  input: { displayName: string; kind?: string | null; defaultAssistantId?: string | null },
): Promise<ConnectCustomChannelResult> {
  const res = await authFetch(
    `${API_URL}/api/workspaces/${encodeURIComponent(workspaceId)}/channels/custom`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // The route's schema is strict: omit empty optionals rather than sending null.
      body: JSON.stringify({
        displayName: input.displayName,
        ...(input.kind && input.kind.trim() ? { kind: input.kind.trim() } : {}),
        ...(input.defaultAssistantId ? { defaultAssistantId: input.defaultAssistantId } : {}),
      }),
    },
  );
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string; detail?: string };
    throw new Error(data.detail ?? data.error ?? `Custom channel create failed (${res.status})`);
  }
  return (await res.json()) as ConnectCustomChannelResult;
}

export async function rotateCustomChannelToken(
  workspaceId: string,
  channelId: string,
): Promise<{ bridgeToken: string }> {
  const res = await authFetch(
    `${API_URL}/api/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/custom/rotate-token`,
    { method: "POST" },
  );
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error ?? `Token rotate failed (${res.status})`);
  }
  return (await res.json()) as { bridgeToken: string };
}

/**
 * Bridge state for the Studio card. A bridge that has never reported leaves
 * the route with nothing to say — an empty / null body is normalized to
 * `connecting` + offline so the card renders the "not reported yet" line.
 */
export async function getCustomChannelState(
  workspaceId: string,
  channelId: string,
): Promise<CustomChannelState> {
  const res = await authFetch(
    `${API_URL}/api/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/custom/state`,
  );
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error ?? `Bridge state failed (${res.status})`);
  }
  // The route replies { state: {...} } (or { state: null } before the bridge
  // first reports). Unwrap it; tolerate a bare object too.
  const body = (await res.json().catch(() => null)) as
    | { state?: Partial<CustomChannelState> | null }
    | Partial<CustomChannelState>
    | null;
  const raw: Partial<CustomChannelState> | null =
    (body && "state" in body ? body.state : (body as Partial<CustomChannelState> | null)) ?? null;
  return {
    status: raw?.status ?? "connecting",
    message: raw?.message ?? null,
    accountLabel: raw?.accountLabel ?? null,
    action: raw?.action ?? null,
    bridgeVersion: raw?.bridgeVersion ?? null,
    lastSeenAt: raw?.lastSeenAt ?? null,
    online: raw?.online ?? false,
    outboxDepth: typeof raw?.outboxDepth === "number" ? raw.outboxDepth : 0,
  };
}

export async function submitCustomChannelInput(
  workspaceId: string,
  channelId: string,
  input: { requestId: string; value: string },
): Promise<void> {
  const res = await authFetch(
    `${API_URL}/api/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/custom/input`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    },
  );
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error ?? `Input submit failed (${res.status})`);
  }
}

export async function disconnectCustomChannel(
  workspaceId: string,
  channelId: string,
): Promise<void> {
  const res = await authFetch(
    `${API_URL}/api/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/custom/disconnect`,
    { method: "POST" },
  );
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error ?? `Bridge disconnect failed (${res.status})`);
  }
}

export async function listChannelAssistants(
  workspaceId: string,
  channelId: string,
): Promise<ChannelAssistant[]> {
  const res = await authFetch(
    `${API_URL}/api/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/assistants`,
  );
  if (!res.ok) throw new Error(`Failed to load routing (${res.status})`);
  const data = (await res.json()) as { assistants?: ChannelAssistant[] };
  return Array.isArray(data.assistants) ? data.assistants : [];
}

export async function attachChannelAssistant(
  workspaceId: string,
  channelId: string,
  assistantId: string,
  externalSurfaceId: string | null,
  modelAlias?: ChannelModelAlias,
): Promise<ChannelAssistant> {
  const body: Record<string, unknown> = { assistantId, externalSurfaceId };
  if (modelAlias) body.modelAlias = modelAlias;
  const res = await authFetch(
    `${API_URL}/api/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/assistants`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as {
      error?: string;
      detail?: string;
    };
    throw new Error(err.detail ?? err.error ?? `Attach failed (${res.status})`);
  }
  const data = (await res.json()) as { assistant: ChannelAssistant };
  return data.assistant;
}

/**
 * Patch a routing row's per-routing model alias. Today this is the only
 * mutable field on `channel_assistants` (assistant + surface assignments
 * are immutable — callers detach+attach to change them).
 */
export async function updateChannelAssistant(
  workspaceId: string,
  channelId: string,
  channelAssistantId: string,
  patch: { modelAlias?: ChannelModelAlias },
): Promise<ChannelAssistant> {
  const res = await authFetch(
    `${API_URL}/api/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/assistants/${encodeURIComponent(channelAssistantId)}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    },
  );
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as {
      error?: string;
      detail?: string;
    };
    throw new Error(err.detail ?? err.error ?? `Update failed (${res.status})`);
  }
  const data = (await res.json()) as { assistant: ChannelAssistant };
  return data.assistant;
}

export async function detachChannelAssistant(
  workspaceId: string,
  channelId: string,
  channelAssistantId: string,
): Promise<void> {
  const res = await authFetch(
    `${API_URL}/api/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/assistants/${encodeURIComponent(channelAssistantId)}`,
    { method: "DELETE" },
  );
  if (!res.ok) throw new Error(`Detach failed (${res.status})`);
}

export type ChannelRecording = { id: string; conversationId: string; enabled: boolean;
  destination: "personal" | "workspace"; projectId: string | null; revision: number; sessionId: string | null };
export type ChannelRecordings = { ownership: "mine" | "other" | "needs_confirmation"; recordings: ChannelRecording[] };
export async function getChannelRecordings(workspaceId: string, channelId: string): Promise<ChannelRecordings> {
  const response = await authFetch(`${API_URL}/api/workspaces/${workspaceId}/channels/${channelId}/recordings`);
  if (!response.ok) throw new Error("recording_unavailable");
  return response.json();
}
export async function confirmRecordingOwner(workspaceId: string, channelId: string): Promise<void> {
  const response = await authFetch(`${API_URL}/api/workspaces/${workspaceId}/channels/${channelId}/recording-owner`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ confirmConnectedByMe: true }),
  });
  if (!response.ok) throw new Error("recording_unavailable");
}
export async function updateChannelRecording(workspaceId: string, channelId: string, row: ChannelRecording,
  changes: Pick<ChannelRecording, "enabled" | "destination" | "projectId">): Promise<ChannelRecording> {
  const response = await authFetch(`${API_URL}/api/workspaces/${workspaceId}/channels/${channelId}/recordings/${row.id}`, {
    method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ revision: row.revision, ...changes }),
  });
  if (!response.ok) throw new Error("recording_unavailable");
  return response.json();
}

/** Reviewed metadata only. No retained message or tool content is returned. */
export type LegacyGroupRecoveryCandidate = {
  sessionId: string; conversationId: string; assistantId: string; assistantName: string | null;
  title: string | null; messageCount: number; skippedMessageCount: number; snapshotToken: string;
  sensitivity: string; compartments: string[]; projectId: string | null; projectName: string | null;
};
export type LegacyGroupRecoveryPreview = { candidates: LegacyGroupRecoveryCandidate[] };
class LegacyGroupRecoveryError extends Error {
  constructor(readonly status: number) { super("legacy_group_recovery_unavailable"); }
}
function legacyGroupRecoveryUrl(workspaceId: string, channelId: string): string {
  return `${API_URL}/api/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/recordings/legacy-recovery`;
}
export async function previewLegacyGroupRecovery(workspaceId: string, channelId: string): Promise<LegacyGroupRecoveryPreview> {
  const response = await authFetch(legacyGroupRecoveryUrl(workspaceId, channelId));
  if (!response.ok) throw new LegacyGroupRecoveryError(response.status);
  return response.json();
}
export async function restoreLegacyGroupContext(workspaceId: string, channelId: string,
  reviewed: Pick<LegacyGroupRecoveryCandidate, "sessionId" | "snapshotToken">): Promise<{ sessionId: string; policyId: string; revision: number }> {
  const response = await authFetch(legacyGroupRecoveryUrl(workspaceId, channelId), {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId: reviewed.sessionId, snapshotToken: reviewed.snapshotToken,
      confirmConnectedByMe: true, confirmHistoryReview: true }),
  });
  if (!response.ok) throw new LegacyGroupRecoveryError(response.status);
  return response.json();
}
