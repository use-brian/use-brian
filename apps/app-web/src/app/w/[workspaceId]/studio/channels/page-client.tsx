"use client";

/**
 * Studio → Channels section (app-web), master-detail.
 *
 * The workspace-channels operator surface (Phase D of
 * docs/architecture/channels/adapter-pattern.md → "Workspace channels").
 * Channels are owned by the workspace — this page lists them, renames them,
 * edits each one's clearance and enabled capabilities, and wires per-surface
 * assistant routing. Channels are *created* by connecting a bot from the
 * "+ Add channel" modal (`AddChannelDialog`); there is no separate "new
 * channel" page.
 *
 * Mirrors Studio → Connectors / Events: a left rail groups every channel by
 * status — Needs attention (revoked/invalid) / Active — and the selected
 * row's management panel renders beside it (clearance + capabilities, bot behavior config,
 * assistant routing, disconnect). Bucketing is the pure helper
 * `@/lib/channel-rail-groups` ([COMP:app-web/channel-rail-groups]).
 *
 * app-web deltas vs the retired apps/web page:
 *   - `activeId` comes from the app-web `useWorkspaces()` adapter (route-
 *     derived id + fetched workspace list); the Studio layout mounts
 *     `useWorkspaceFetch` so the plan-gated `RoutingModelPicker` resolves
 *     `workspaces`.
 *   - Channels SDK is the local mirror (`@/lib/api/channels`); `buildManifest`
 *     comes from the ported `@/components/slack-setup-inline`.
 *
 * Backed by the `/api/workspaces/:workspaceId/channels` routes via
 * `@/lib/api/channels`.
 *
 * [COMP:app-web/studio-channels]
 */

import { ChannelRecordingsPanel } from "@/components/channels/channel-recordings";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useT } from "@/lib/i18n/client";
import { format } from "@/lib/i18n/format";
import { cn } from "@/lib/utils";
import { useWorkspaces } from "@/contexts/workspace-context";
import { authFetch } from "@/lib/auth-fetch";
import { buildManifest } from "@/components/slack-setup-inline";
import { buildTeamsAppPackage } from "@/lib/teams-app-package";
import { WorkspaceConnectorToolList } from "@/components/connectors/connector-tool-governance";
import { OFFICIAL_CONNECTOR_TOOLS } from "@use-brian/shared/builtin-connectors";
import { channelIdentityFor } from "@use-brian/shared";
import { ConnectorIcon } from "@/components/connectors/connector-icon";
import {
  availableRowKey,
  groupChannelRail,
  type ChannelRailGroupId,
} from "@/lib/channel-rail-groups";
import { QRCodeSVG } from "qrcode.react";
import {
  connectWhatsappIngest,
  getWhatsappIngest,
  getWhatsappBot,
  enableWhatsappBot,
  disableWhatsappBot,
  addWhatsappBotTrigger,
  deleteWhatsappBotTrigger,
  setWhatsappBotAccess,
  setWhatsappBotBehavior,
  type WhatsappGroup,
  type WhatsappBotConfig,
  type WhatsappBotSendScope,
  type WhatsappBotAccessMode,
} from "@/lib/api/whatsapp-ingest";
import { deploymentCapabilities, isHostedEdition } from "@/lib/edition";
import { modelTierPlanGateApplies } from "@/lib/plan-gate";
import { confirmDialog } from "@/components/ui/confirm-dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Switch } from "@/components/ui/switch";
import {
  API_URL,
  listChannels,
  updateChannel,
  updateChannelConfig,
  syncChannelSlashCommands,
  deleteChannel,
  connectSlackChannel,
  connectTelegramChannel,
  connectDiscordChannel,
  connectFeishuChannel,
  connectMsTeamsChannel,
  connectWhatsAppCloudChannel,
  listWhatsAppCloudGroups,
  createWhatsAppCloudGroup,
  connectCustomChannel,
  rotateCustomChannelToken,
  getCustomChannelState,
  submitCustomChannelInput,
  disconnectCustomChannel,
  customChannelBridgePath,
  attachChannelAssistant,
  detachChannelAssistant,
  updateChannelAssistant,
  type Channel,
  type ChannelAssistant,
  type ChannelCapability,
  type ChannelClearance,
  type ChannelConfigPatch,
  type ChannelIntegrationConfig,
  type ChannelModelAlias,
  type CustomChannelState,
  type WhatsAppCloudGroup,
  type RequireMentionOverride,
  type UserAccessMode,
} from "@/lib/api/channels";
import type { StudioAssistantSummary } from "@/lib/api/studio";
import { BackButton } from "@/components/ui/back-button";
import { Button } from "@/components/ui/button";
import { RailSurfaceSkeleton } from "@/components/chrome/surface-skeleton";
import { isPhoneViewport } from "@/lib/viewport";
import { useChannelsData } from "./use-channels-data";
import { DeliveryAudienceSection } from "./delivery-audience-section";
import { ChannelMessagePreview } from "./channel-message-preview";
import { ChannelReactionSetting, ChannelSettingHelp, ChannelSettingRow, ConfigToggle } from "./channel-settings-controls";
import {
  probeEmailInboxes,
  createEmailInbox,
  updateEmailInbox,
  deleteEmailInbox,
  type EmailInbox,
  type EmailDomainSummary,
} from "@/lib/api/email-inboxes";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  SearchableSelect,
  type SearchableSelectItem,
} from "@/components/ui/searchable-select";
import { StudioTopbarActions } from "@/components/studio/studio-topbar";
import { ScrollableNav } from "@/components/scrollable-nav";
import { ChannelIdentityFooter } from "@/components/channel-identity/channel-identity";
import { WechatConnectTab } from "./wechat-connect";
import { getUserInfo } from "@/lib/user";
import { DISPLAY_API_URL } from "@/lib/display-api-url";
import {
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Ellipsis,
  ExternalLink,
  KeyRound,
  MessageCircle,
  MessagesSquare,
  Mail,
  Pencil,
  Plus,
  Settings2,
  Shield,
  Terminal,
  Unplug,
  UserRound,
  X,
} from "lucide-react";
import { Dialog } from "@base-ui/react/dialog";
import { Tabs } from "@base-ui/react/tabs";

// Slack manifest's `request_url` must be a syntactically valid URL — Slack
// posts a verification challenge to it. Our slack route returns the challenge
// for any URL regardless of channel id (the route's url_verification handler
// runs before integration lookup), so this placeholder satisfies Slack until
// the real URL is shown after Connect and the user updates Event Subscriptions.
// Uses the absolute display origin: in dev the fetch base is blanked
// (next.config rewrite) and a relative URL would be invalid in the manifest.
const PLACEHOLDER_SLACK_WEBHOOK_URL = `${DISPLAY_API_URL}/webhook/slack/REPLACE-AFTER-CONNECT`;

/**
 * Canonical least-privilege Feishu/Lark permission import for Brian's base
 * channel path. Ambient all-group ingestion intentionally remains a separate
 * administrator-approved upgrade and is not part of this clipboard value.
 */
export const FEISHU_PERMISSION_IMPORT = JSON.stringify(
  {
    scopes: {
      tenant: [
        "contact:contact:readonly_as_app",
        "contact:user.base:readonly",
        "contact:user.email:readonly",
        "im:message:send_as_bot",
        "im:message:readonly",
        "im:message:update",
        "cardkit:card:write",
        "im:message:recall",
        "im:message.reactions:write_only",
        "im:resource",
        "im:chat:read",
        "im:chat.members:read",
        "im:message.group_at_msg:readonly",
        "im:message.p2p_msg:readonly",
      ],
      user: [],
    },
  },
  null,
  2,
);

const FEISHU_CHANNEL_EVENTS = [
  "im.message.receive_v1",
  "im.message.reaction.created_v1",
  "im.message.reaction.deleted_v1",
] as const;
const FEISHU_CARD_CALLBACK = "card.action.trigger";

/**
 * Reuse the channel provider marks from the Events rail.
 */
function ChannelTypeIcon({ type }: { type: Channel["channelType"] }) {
  if (type === "email") return <Mail size={18} aria-hidden />;
  if (type === "wechat") return <MessagesSquare size={18} aria-hidden />;
  if (type === "custom") return <Unplug size={18} aria-hidden />;
  return <ConnectorIcon connectorId={type} />;
}

/** Status pill — shared by the detail headers (Connectors/Events parity). */
function pillCls(tone: "on" | "off" | "attention"): string {
  return cn(
    "shrink-0 rounded-full px-2 py-0.5 text-xs font-medium",
    tone === "attention"
      ? "bg-amber-500/10 text-amber-600 dark:text-amber-400"
      : tone === "on"
        ? "bg-primary/10 text-primary"
        : "bg-muted text-muted-foreground",
  );
}

// Server-invite URL for a freshly connected Discord bot. A bot must be in a
// server before any user can message it, so the connect success state offers
// this. `client_id` is the bot's Application id (== bot user id). Permissions
// integer = View Channels (1<<10) + Send Messages (1<<11) + Read Message
// History (1<<16) + Add Reactions (1<<6) = 68672.
function discordInviteUrl(botId: string): string {
  return `https://discord.com/oauth2/authorize?client_id=${encodeURIComponent(botId)}&scope=bot&permissions=68672`;
}

export function normalizeWhatsAppPhoneNumberInput(value: string): string | null {
  const trimmed = value.trim();
  if (!/^\+?[\d\s().-]+$/.test(trimmed)) return null;
  const rawDigits = trimmed.replace(/\D/g, "");
  const digits = trimmed.startsWith("00") ? rawDigits.slice(2) : rawDigits;
  return /^[1-9]\d{7,14}$/.test(digits) ? digits : null;
}

const CLEARANCES: ChannelClearance[] = ["public", "internal", "confidential"];

/** A platform the connect form can create a channel for. */
type ChannelPlatform = "slack" | "telegram" | "discord" | "feishu" | "whatsapp" | "email" | "msteams" | "wechat" | "custom";

/**
 * Every platform this deployment can connect, in connect-modal tab order.
 * Shared by the modal's tab strip and the rail's Available group so the two
 * never disagree about what can be connected. Email needs a configured
 * provider.
 */
function connectablePlatforms(emailConfigured: boolean): ChannelPlatform[] {
  return [
    "slack",
    "telegram",
    "discord",
    "feishu",
    "msteams",
    "whatsapp",
    "wechat",
    "custom",
    ...(emailConfigured ? (["email"] as const) : []),
  ];
}
const CAPABILITIES: ChannelCapability[] = ["chat", "broadcast", "ingest"];

/**
 * Ordering helper mirroring the SQL `sensitivity_rank()` IMMUTABLE function
 * (migration 065). A member can only see/update channels whose clearance
 * ranks ≤ their own clearance — the dropdown is filtered to that subset.
 */
function clearanceRank(c: ChannelClearance): number {
  return c === "public" ? 1 : c === "internal" ? 2 : 3;
}

/**
 * Pull the caller's own `workspace_members` row for `workspaceId` off the
 * existing `GET /workspaces/:id` endpoint. The endpoint returns `members[]`
 * with one row per workspace member; we match on `me.id` to find ours.
 *
 * Two fields are read from it. `clearance` filters the clearance dropdown to
 * the caller's own tier (RLS would reject a higher one anyway). `role` gates
 * the rename affordance — the PATCH route refuses `displayName` from a plain
 * member, so showing the pencil to one would only produce a 403.
 *
 * Returns nulls on any failure: the UI then keeps its safe 'internal' default
 * and treats the caller as a non-admin, so a failed probe never *grants* an
 * affordance the server would reject.
 */
// The caller's `workspace_members` probe (`fetchWorkspaceMembership`) lives
// with the page's data hook in `./use-channels-data.ts`.

export default function StudioChannelsPage() {
  const t = useT();
  const { activeId } = useWorkspaces();
  // The channel list (with its per-channel routing rows), the assistant list
  // and the caller's membership read three cached keys in parallel
  // (instant-navigation N1 / N7): a revisit paints the rail on the first
  // frame; connect / rename / detach / disconnect write through the same key.
  //
  // `myClearance` (from GET /workspaces/:id, migration 153) defaults to
  // 'internal' - the schema-level default - until the probe lands, and
  // filters the clearance dropdown to options at or below the caller's own
  // tier, mirroring the RLS WITH CHECK on `channels`. `myRole` is null until
  // it resolves (and on failure) - rename stays hidden until we positively
  // know the caller is an owner or admin.
  const {
    channels,
    routing,
    error,
    assistants,
    myClearance: membershipClearance,
    myRole,
    refresh: refreshChannels,
    updateChannels,
    updateRouting,
    refreshRouting,
  } = useChannelsData(activeId);
  const myClearance: ChannelClearance = membershipClearance ?? "internal";
  const [addOpen, setAddOpen] = useState(false);
  // Master-detail selection — a rail row key (a channel UUID, or
  // `available:<platform>` for a not-yet-connected platform);
  // null / stale keys resolve to the first rail row.
  const [selected, setSelected] = useState<string | null>(null);
  // Phone single-pane (responsive contract M1 / M5): below `md` the rail and
  // the panel are two screens; a tapped row (or a fresh connect) opens the
  // panel and Back returns to the rail. Inert on `md+`.
  const [detailOpen, setDetailOpen] = useState(false);
  const detailRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLElement>(null);
  const linkedChannelRef = useRef<string | null>(null);
  // The available platform whose inline connect form is open. Pinned so the
  // row survives its own first connect while the form shows a one-time
  // success screen (webhook URL, pairing code); cleared on Done.
  const [pinnedPlatform, setPinnedPlatform] = useState<ChannelPlatform | null>(
    null,
  );

  // A workspace switch drops the selection and returns to the rail.
  useEffect(() => {
    linkedChannelRef.current = null;
    setSelected(null);
    setDetailOpen(false);
    setPinnedPlatform(null);
  }, [activeId]);

  const revealDetail = useCallback(() => {
    setDetailOpen(true);
    requestAnimationFrame(() => {
      detailRef.current?.scrollIntoView({ block: "start" });
      if (isPhoneViewport()) detailRef.current?.focus({ preventScroll: true });
    });
  }, []);

  const returnToRail = useCallback(() => {
    setDetailOpen(false);
    requestAnimationFrame(() => {
      const rail = railRef.current;
      const row = rail?.querySelector<HTMLButtonElement>('button[aria-current="true"]');
      (row ?? rail)?.focus();
    });
  }, []);

  // A shared link (`?channel=<id>`, e.g. the WeChat staff link) opens that
  // channel's detail once its row is visible; access is still decided by the
  // server for everything the detail does.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const requested = new URLSearchParams(window.location.search).get("channel");
    if (!requested || linkedChannelRef.current === `${activeId}:${requested}`) return;
    if (!channels?.some((c) => c.id === requested)) return;
    linkedChannelRef.current = `${activeId}:${requested}`;
    setSelected(requested);
    revealDetail();
  }, [activeId, channels, revealDetail]);
  // Assistant email inboxes (agentmail.md). Null while probing; a 503 probe
  // means no email provider is configured server-side — the email tab and
  // inbox affordances then stay hidden (the dark contract).
  const [emailInboxes, setEmailInboxes] = useState<EmailInbox[] | null>(null);
  const [emailDomains, setEmailDomains] = useState<EmailDomainSummary[]>([]);
  const [emailConfigured, setEmailConfigured] = useState(false);

  const refreshEmailInboxes = useCallback(async () => {
    if (!activeId) return;
    try {
      const probe = await probeEmailInboxes(activeId);
      if (probe.configured) {
        setEmailConfigured(true);
        setEmailInboxes(probe.inboxes);
        setEmailDomains(probe.domains);
      } else {
        setEmailConfigured(false);
        setEmailInboxes([]);
        setEmailDomains([]);
      }
    } catch {
      // Probe failure hides the surface — same posture as not configured.
      setEmailConfigured(false);
    }
  }, [activeId]);

  useEffect(() => {
    setEmailInboxes(null);
    setEmailConfigured(false);
    void refreshEmailInboxes();
  }, [refreshEmailInboxes]);

  const onChannelUpdated = useCallback(
    (updated: Channel) => {
      updateChannels((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
    },
    [updateChannels],
  );

  // Patch a freshly connected channel into the list. `select` jumps the
  // detail panel to it; the inline Available panel passes false so its form
  // can finish showing a one-time success screen, and selects on Done.
  const installChannel = useCallback(
    async (created: Channel, select: boolean) => {
      if (channels === null) {
        // The dialog opened before the list ever landed (nothing cached to
        // patch): let the in-flight or next load pick the new row up.
        void refreshChannels();
      } else {
        updateChannels((prev) => {
          // Re-install hits the same channel id — replace in place; new
          // channels prepend so the user sees their fresh install first.
          const at = prev.findIndex((c) => c.id === created.id);
          if (at >= 0) {
            const next = [...prev];
            next[at] = created;
            return next;
          }
          return [created, ...prev];
        });
      }
      if (select) {
        // Jump the detail panel to the fresh install - on a phone the pane
        // swaps to it, so the user is not left looking at the rail.
        setSelected(created.id);
        revealDetail();
      }
      // The backend may have seeded a default `channel_assistants` row when
      // `defaultAssistantId` was provided — pull routing so the new panel
      // shows it.
      await refreshRouting(created.id);
    },
    [channels, refreshChannels, updateChannels, refreshRouting, revealDetail],
  );
  const onChannelCreated = useCallback(
    (created: Channel) => installChannel(created, true),
    [installChannel],
  );
  const onInlineChannelCreated = useCallback(
    (created: Channel) => installChannel(created, false),
    [installChannel],
  );

  const onChannelDeleted = useCallback(
    (channelId: string) => {
      updateChannels((prev) => prev.filter((c) => c.id !== channelId));
      updateRouting((prev) => {
        if (!(channelId in prev)) return prev;
        const next = { ...prev };
        delete next[channelId];
        return next;
      });
      if (isPhoneViewport()) returnToRail();
    },
    [returnToRail, updateChannels, updateRouting],
  );

  const tr = t.studioPage.channels;

  // ── Rail bucketing + selection resolution ─────────────────────
  const { groups: railGroups, hiddenAvailable } = groupChannelRail({
    channels: channels ?? [],
    platforms: connectablePlatforms(emailConfigured),
    pinnedPlatform,
  });
  const groupLabels: Record<ChannelRailGroupId, string> = {
    attention: tr.sectionAttention,
    active: tr.sectionActive,
    available: tr.sectionAvailable,
  };
  const railOrder = railGroups.flatMap((g) => g.rows);
  const sel = railOrder.find((r) => r.key === selected) ?? railOrder[0] ?? null;
  const selKey = sel?.key ?? null;

  // Leaving an available panel releases its pin.
  useEffect(() => {
    if (pinnedPlatform && selKey !== availableRowKey(pinnedPlatform)) {
      setPinnedPlatform(null);
    }
  }, [pinnedPlatform, selKey]);

  function railRowButton(row: (typeof railOrder)[number]) {
    const isSel = selKey === row.key;
    const isChannel = row.kind === "channel";
    const label = isChannel
      ? row.channel.displayName
      : tr.add.platform[row.platform];
    const subtitle = isChannel
      ? tr.platforms[row.channel.channelType]
      : tr.availableSubtitle;
    const iconType = isChannel ? row.channel.channelType : row.platform;
    // Available rows carry no status dot: nothing is connected yet.
    const dot: "on" | "attention" | null = !isChannel
      ? null
      : row.channel.status === "active"
        ? "on"
        : "attention";
    return (
      <li key={row.key}>
        <button
          type="button"
          onClick={() => {
            setSelected(row.key);
            revealDetail();
          }}
          aria-current={isSel ? "true" : undefined}
          className={cn(
            "flex min-h-11 w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-sm transition-colors md:min-h-10",
            isSel
              ? "bg-muted font-medium text-foreground"
              : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
          )}
        >
          <span aria-hidden className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground">
            <ChannelTypeIcon type={iconType} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate">{label}</span>
            <span className="block truncate text-[11px] font-normal text-muted-foreground">
              {subtitle}
            </span>
          </span>
          {isChannel && dot && (
            <span
              aria-label={tr.status[row.channel.status]}
              role="img"
              className={cn(
                "h-1.5 w-1.5 shrink-0 rounded-full",
                dot === "attention" ? "bg-amber-500" : "bg-emerald-600 dark:bg-emerald-400",
              )}
            />
          )}
        </button>
      </li>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <StudioTopbarActions>
        {activeId && (
          <button
            type="button"
            onClick={() => setAddOpen(true)}
            className="inline-flex h-11 shrink-0 items-center text-sm font-medium rounded-md bg-action text-action-foreground px-3 sm:h-8"
          >
            {tr.add.cta}
          </button>
        )}
      </StudioTopbarActions>

      {activeId && (
        <AddChannelDialog
          open={addOpen}
          onClose={() => setAddOpen(false)}
          workspaceId={activeId}
          assistants={assistants}
          onCreated={onChannelCreated}
          emailConfigured={emailConfigured}
          emailDomains={emailDomains}
          onEmailCreated={refreshEmailInboxes}
          canPrepareForStaff={myRole === "owner" || myRole === "admin"}
        />
      )}

      {!activeId ? (
        <div className="text-sm text-muted-foreground border border-border rounded-md p-4">
          {tr.noActiveWorkspace}
        </div>
      ) : error ? (
        <div className="text-sm text-muted-foreground border border-border rounded-md p-4">
          {tr.loadError}
        </div>
      ) : channels === null ? (
        // Cold: nothing cached for this workspace yet - the rail skeleton
        // holds the geometry (N4), never a "Loading..." sentence.
        <RailSurfaceSkeleton chrome={false} padded={false} />
      ) : railOrder.length === 0 ? (
        <div className="border border-border rounded-md bg-card/50 p-6 flex flex-col gap-1">
          <div className="font-medium text-sm">{tr.emptyTitle}</div>
          <p className="text-sm text-muted-foreground">{tr.emptyBody}</p>
        </div>
      ) : (
        /* ── Master-detail: status-grouped rail + selected channel panel ── */
        <div className="mx-auto grid w-full max-w-6xl overflow-clip rounded-xl border border-border bg-card md:grid-cols-[minmax(10rem,12.5rem)_minmax(0,1fr)]">
          <aside
            className={cn(
              "min-w-0 bg-muted/25 px-2.5 py-3 md:border-r md:border-border md:py-5",
              detailOpen && "max-md:hidden",
            )}
          >
            <nav ref={railRef} tabIndex={-1} aria-label={tr.railAriaLabel} className="flex flex-col gap-4">
              {railGroups.map((g) => (
                <div key={g.id}>
                  <div className="px-2.5 pb-1 text-xs font-medium text-muted-foreground">
                    {groupLabels[g.id]}
                  </div>
                  <ul className="flex flex-col gap-0.5">
                    {g.rows.map(railRowButton)}
                  </ul>
                  {g.id === "available" && hiddenAvailable.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setAddOpen(true)}
                      className="mt-1 flex min-h-11 w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground md:min-h-8"
                    >
                      <Plus className="size-4 shrink-0" aria-hidden />
                      <span>
                        {format(tr.moreChannels, {
                          count: String(hiddenAvailable.length),
                        })}
                      </span>
                    </button>
                  )}
                </div>
              ))}
            </nav>
          </aside>

          {/* Detail — the selected channel's management panel. */}
          <div
            ref={detailRef}
            tabIndex={-1}
            className={cn("min-w-0 scroll-mt-12 px-3 py-3 sm:px-4 md:p-5 lg:p-7", !detailOpen && "max-md:hidden")}
          >
            <div className="mb-3 border-b border-border pb-1 md:hidden">
              <BackButton
                label={tr.backToList}
                onClick={returnToRail}
                className="max-md:min-h-11"
              />
            </div>
            {!sel ? (
              <div className="px-4 py-8 text-center text-sm text-muted-foreground">
                {tr.selectPrompt}
              </div>
            ) : sel.kind === "available" ? (
              <AvailableChannelPanel
                key={`${activeId}:${sel.platform}`}
                platform={sel.platform}
                workspaceId={activeId}
                assistants={assistants}
                emailConfigured={emailConfigured}
                emailDomains={emailDomains}
                onEmailCreated={refreshEmailInboxes}
                onPin={() => setPinnedPlatform(sel.platform)}
                onCreated={onInlineChannelCreated}
                canPrepareForStaff={myRole === "owner" || myRole === "admin"}
                onDone={(createdId) => {
                  setPinnedPlatform(null);
                  if (createdId) setSelected(createdId);
                }}
              />
            ) : (
              <ChannelDetail
                key={`${activeId}:${sel.channel.id}`}
                workspaceId={activeId}
                channel={sel.channel}
                routing={routing[sel.channel.id] ?? []}
                assistants={assistants}
                myClearance={myClearance}
                canRename={myRole === "owner" || myRole === "admin"}
                canManageAudiences={myRole === "owner" || myRole === "admin"}
                canManageRouting={myRole === "owner" || myRole === "admin"}
                onUpdated={onChannelUpdated}
                onLinkedWhatsAppChatChanged={(enabled) => {
                  updateChannels((prev) => prev.map((channel) => {
                    if (channel.id !== sel.channel.id || enabled === channel.enabledCapabilities.includes("chat")) return channel;
                    return {
                      ...channel,
                      enabledCapabilities: enabled
                        ? [...channel.enabledCapabilities, "chat"]
                        : channel.enabledCapabilities.filter((capability) => capability !== "chat"),
                    };
                  }));
                }}
                onRoutingChanged={(saved) => {
                  if (!saved) return refreshRouting(sel.channel.id);
                  // The write returns the actual routing row, including the retained model.
                  updateRouting((prev) => ({
                    ...prev,
                    [saved.channelId]: [
                      ...(prev[saved.channelId] ?? []).filter(
                        (r) => r.externalSurfaceId !== saved.externalSurfaceId,
                      ),
                      saved,
                    ],
                  }));
                }}
                onDeleted={onChannelDeleted}
                emailInbox={
                  sel.channel.channelType === "email"
                    ? (emailInboxes ?? []).find((i) => i.channelId === sel.channel.id) ?? null
                    : null
                }
                onEmailChanged={refreshEmailInboxes}
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * The rail's Available panel: a not-yet-connected platform's connect form,
 * inline in the detail pane instead of the "+ Add channel" modal (the
 * Studio → Connectors Available pattern). It reuses `AddChannelForm` locked to
 * one platform, so the inline path and the modal can never drift.
 *
 * The form's one-time success screens (Slack webhook URL, Telegram pairing
 * code, a custom bridge token) must survive the connect, so the panel pins its
 * row (`onPin`) and the page installs the channel without selecting it; the
 * form's Done selects the new channel. QR platforms (WhatsApp, WeChat) have no
 * success screen and jump straight to the new channel.
 */
function AvailableChannelPanel({
  platform,
  workspaceId,
  assistants,
  emailConfigured,
  emailDomains,
  onEmailCreated,
  onPin,
  onCreated,
  onDone,
  canPrepareForStaff = false,
}: {
  platform: ChannelPlatform;
  workspaceId: string;
  assistants: StudioAssistantSummary[];
  emailConfigured: boolean;
  emailDomains: EmailDomainSummary[];
  onEmailCreated: () => void | Promise<void>;
  onPin: () => void;
  onCreated: (channel: Channel) => void | Promise<void>;
  onDone: (createdId: string | null) => void;
  canPrepareForStaff?: boolean;
}) {
  const t = useT();
  const tr = t.studioPage.channels;
  const createdIdRef = useRef<string | null>(null);
  const jumpsOnConnect = platform === "whatsapp" || platform === "wechat";

  return (
    <div className="space-y-4">
      <div className="flex items-start gap-3">
        <div
          aria-hidden
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground"
        >
          <ChannelTypeIcon type={platform} />
        </div>
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-[15px] font-semibold tracking-tight">
            {tr.add.platform[platform]}
          </h2>
          <p className="text-[12px] text-muted-foreground">
            {tr.availableBlurb[platform]}
          </p>
        </div>
      </div>
      <div className="rounded-lg border border-border px-4 py-4">
        <AddChannelForm
          workspaceId={workspaceId}
          assistants={assistants}
          emailConfigured={emailConfigured}
          emailDomains={emailDomains}
          onEmailCreated={onEmailCreated}
          initialPlatform={platform}
          lockPlatform
          canPrepareForStaff={canPrepareForStaff}
          onCreated={async (channel) => {
            createdIdRef.current = channel.id;
            if (jumpsOnConnect) {
              await onCreated(channel);
              onDone(channel.id);
              return;
            }
            onPin();
            await onCreated(channel);
          }}
          onClose={() => onDone(createdIdRef.current)}
        />
      </div>
    </div>
  );
}

type ChannelDetailTab = "reply" | "access" | "routing" | "identity";

const DETAIL_ICON_BUTTON = "inline-flex size-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50 md:size-8 [@media(pointer:coarse)]:size-11";
const DETAIL_BUTTON = "inline-flex min-h-11 items-center justify-center gap-1.5 rounded-lg border border-border bg-background px-3 py-1.5 text-sm font-medium hover:bg-muted disabled:opacity-50 md:min-h-8 [@media(pointer:coarse)]:min-h-11";
const DETAIL_DISCLOSURE = "group border-t border-border pt-1 [&_summary::-webkit-details-marker]:hidden";
const DETAIL_SUMMARY = "flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-md py-2 text-sm font-medium hover:text-foreground md:min-h-8 [@media(pointer:coarse)]:min-h-11";
const ACCESS_PICKER = "min-h-11 min-w-11 w-fit max-w-full border-transparent bg-transparent px-1.5 whitespace-normal text-muted-foreground hover:bg-muted focus-visible:border-transparent focus-visible:bg-muted max-md:text-sm md:min-h-8 md:min-w-8 md:text-sm dark:bg-transparent dark:focus-visible:bg-muted data-[size=sm]:h-auto *:data-[slot=select-value]:line-clamp-none *:data-[slot=select-value]:block *:data-[slot=select-value]:wrap-anywhere *:data-[slot=select-value]:text-end";
const CHANNEL_SELECT_POPUP = "w-max min-w-0 max-w-[min(var(--available-width),calc(100vw_-_1rem))] [&_[data-slot=select-item]>*:first-child]:block [&_[data-slot=select-item]>*:first-child]:min-w-0 [&_[data-slot=select-item]>*:first-child]:shrink [&_[data-slot=select-item]>*:first-child]:wrap-anywhere [&_[data-slot=select-item]>*:first-child]:whitespace-normal";

/** The selected channel's settings, scoped by workspace and channel id. */
export function ChannelDetail({
  workspaceId,
  channel,
  routing,
  assistants,
  myClearance,
  canRename,
  canManageAudiences = false,
  canManageRouting = false,
  onUpdated,
  onLinkedWhatsAppChatChanged,
  onRoutingChanged,
  onDeleted,
  emailInbox = null,
  onEmailChanged,
}: {
  workspaceId: string;
  channel: Channel;
  routing: ChannelAssistant[];
  assistants: StudioAssistantSummary[];
  myClearance: ChannelClearance;
  /**
   * Whether the caller may rename the channel — workspace owner or admin only,
   * mirroring the `rename_requires_admin` gate on the PATCH route. Destination
   * approvals have their own explicit admin gate below.
   */
  canRename: boolean;
  /** Explicit owner/admin gate for destination approval, fail closed while loading. */
  canManageAudiences?: boolean;
  canManageRouting?: boolean;
  onUpdated: (c: Channel) => void;
  onLinkedWhatsAppChatChanged?: (enabled: boolean) => void;
  onRoutingChanged: (saved?: ChannelAssistant) => void | Promise<void>;
  onDeleted: (channelId: string) => void;
  emailInbox?: EmailInbox | null;
  onEmailChanged?: () => void | Promise<void>;
}) {
  const t = useT();
  const tr = t.studioPage.channels;
  const copy = tr.detail;
  const [tab, setTab] = useState<ChannelDetailTab>("reply");
  const [visitedTabs, setVisitedTabs] = useState<ChannelDetailTab[]>(["reply"]);
  // These panels share their provider's draft and mutation state with Reply.
  const [accessSlot, setAccessSlot] = useState<HTMLDivElement | null>(null);
  const [routingSlot, setRoutingSlot] = useState<HTMLDivElement | null>(null);
  const [saving, setSaving] = useState(false);
  // Keep any save failure next to the control that needs attention.
  const [accessError, setAccessError] = useState<string | null>(null);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  // Header rename. The panel is keyed by channel id upstream, so this state is
  // per-channel by construction; the draft is seeded when the user opens the
  // editor rather than mirrored from the prop, so an in-flight edit survives
  // an unrelated refresh of the channel row.
  const [renaming, setRenaming] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const nameInput = useRef<HTMLInputElement>(null);
  const renameButton = useRef<HTMLButtonElement>(null);
  const [attachAssistantId, setAttachAssistantId] = useState("");
  const [destination, setDestination] = useState<{ id: string; memberId?: string }>({ id: "" });
  const [routingBusy, setRoutingBusy] = useState(false);
  const [routingError, setRoutingError] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState(false);
  const disconnectInFlight = useRef(false);
  const [webhookCopyState, setWebhookCopyState] = useState<"idle" | "copied" | "error">("idle");
  const slackWebhookUrl = `${DISPLAY_API_URL}/webhook/slack/${channel.id}`;
  const slashCommandSyncInFlight = useRef(false);
  const [slashCommandSyncState, setSlashCommandSyncState] = useState<
    | { status: "idle" | "pending" | "error" }
    | { status: "success"; commandCount: number; omittedCount: number }
  >({ status: "idle" });

  async function onDisconnect(): Promise<void> {
    if (disconnectInFlight.current) return;
    disconnectInFlight.current = true;
    const dc = tr.disconnect;
    const isWhatsAppCloud =
      channel.channelType === "whatsapp" && channel.integrationProvider === "cloud_api";
    const ok = await confirmDialog({
      title: dc.confirmTitle,
      description: isWhatsAppCloud ? dc.whatsappCloudWarning : dc.warning,
      confirmLabel: dc.confirm,
      cancelLabel: dc.cancel,
      variant: "destructive",
    });
    if (!ok) {
      disconnectInFlight.current = false;
      return;
    }
    setDeleting(true);
    setDeleteError(false);
    try {
      if (channel.channelType === "email") {
        // Email inboxes tear down through their own surface — it deletes the
        // vendor inbox + connector instance before the channel row cascades.
        await deleteEmailInbox({ workspaceId, channelId: channel.id });
      } else {
        await deleteChannel(workspaceId, channel.id);
      }
      onDeleted(channel.id);
      // On success the panel unmounts via onDeleted — leave `deleting` true
      // so the button stays disabled during the brief unmount window.
    } catch {
      setDeleteError(true);
      setDeleting(false);
      disconnectInFlight.current = false;
    }
  }

  const assistantItems = useMemo(
    () => new Map(assistants.map((a) => [a.id, a.name])),
    [assistants],
  );
  // The leased directory can change before the channel snapshot does.
  const visibleRoutes = routing.filter((r) => assistantItems.has(r.assistantId));
  const defaultRoute = visibleRoutes.find((r) => r.externalSurfaceId === null);
  const overrides = visibleRoutes.filter((r) => r.externalSurfaceId !== null);
  const canOverride = canManageRouting && (channel.channelType !== "whatsapp" || channel.integrationProvider === "cloud_api")
    && channel.channelType !== "wechat" && channel.channelType !== "custom";
  const selectedOverride = assistantItems.has(attachAssistantId) ? attachAssistantId : null;
  // Only use the current bot's observed private chats. A group or an unlinked
  // DM must never borrow a member name, even if the two snapshots disagree.
  const feishuChats = useMemo(() => {
    if (!canManageRouting || channel.channelType !== "feishu") return;
    const members = new Map(channel.feishuPrivateChats?.map((row) => [row.chatId, row]));
    const chats = new Map<string, SearchableSelectItem & { memberId?: string }>();
    const labelCounts = new Map<string, number>();
    for (const { chatId, chatTitle, chatType } of channel.config?.seenChats ?? []) {
      const member = chatType === "p2p" ? members.get(chatId) : undefined;
      const label = member?.name.trim() || (chatType === "group" && chatTitle) || chatId;
      const badge = chatType === "group" ? copy.feishuGroup
        : chatType === "p2p" ? copy.feishuPrivate : undefined;
      chats.set(chatId, { value: chatId, label, badge, memberId: member?.memberId });
      labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
    }
    // Keep duplicate names distinguishable on the selected trigger as well
    // as in the list. Long provider IDs can share the same visible prefix.
    for (const item of chats.values()) {
      if (item.badge && (labelCounts.get(item.label) ?? 0) > 1) {
        item.badge += " · " + item.value.slice(-6);
      } else if (item.label !== item.value) {
        item.hint = item.value;
      }
    }
    return chats;
  }, [canManageRouting, channel.channelType, channel.config?.seenChats, channel.feishuPrivateChats, copy]);
  // Pin the reviewed binding across revalidation, including unlink or relink.
  const attachSurface = feishuChats?.get(destination.id.trim())?.memberId === destination.memberId
    ? destination.id : "";
  const validSurface = feishuChats && !feishuChats.has(attachSurface.trim())
    ? FEISHU_CHAT_ID.test(attachSurface.trim()) : Boolean(attachSurface.trim());

  const assistantName = defaultRoute ? assistantItems.get(defaultRoute.assistantId) : undefined;
  const isEmail = channel.channelType === "email";
  const isCloud = channel.channelType === "whatsapp" && channel.integrationProvider === "cloud_api";
  const isLinkedWhatsApp = channel.channelType === "whatsapp" && !isCloud;
  const identity = channelIdentityFor(channel.channelType, channel.integrationProvider);
  // The WhatsApp identity proof is tied to the official number, which has no Studio row.
  const hasIdentity = channel.channelType !== "whatsapp" && (identity.connect !== "unavailable" || identity.emailMatching);
  const hasRouting = isEmail || canManageRouting || visibleRoutes.length > 0;
  const replyPresentation = isEmail ? { label: copy.inbox, Icon: Mail }
    : channel.channelType === "custom" ? { label: copy.bridge, Icon: Unplug }
    : channel.channelType === "discord" ? { label: copy.discordMessages, Icon: Terminal }
    : isCloud ? { label: copy.businessNumber, Icon: MessageCircle }
    : { label: copy.replies, Icon: MessageCircle };
  const tabs: { id: ChannelDetailTab; label: string; Icon: typeof Bot }[] = [
    { id: "reply", ...replyPresentation },
    { id: "access", label: copy.access, Icon: Shield },
  ];
  if (hasRouting) tabs.push({ id: "routing", label: isEmail ? copy.senderRules : copy.routing, Icon: Bot });
  if (hasIdentity) tabs.push({ id: "identity", label: copy.identity, Icon: UserRound });
  const activeTab = tabs.some(({ id }) => id === tab) ? tab : "reply";

  async function patch(
    p: Partial<Pick<Channel, "clearance" | "enabledCapabilities" | "displayName">>,
  ): Promise<boolean> {
    const setError = p.displayName !== undefined ? setRenameError
      : p.clearance !== undefined ? setAccessError : setImportError;
    setSaving(true);
    setError(null);
    try {
      onUpdated(await updateChannel(workspaceId, channel.id, p));
      return true;
    } catch (e) {
      // The route now translates RLS clearance rejections into a 403 with
      // `error: 'clearance_exceeds_member_tier'`; pick that up so we can
      // explain *why* it failed instead of the generic "couldn't save".
      const msg = (e as Error).message;
      setError(
        msg.includes("clearance_exceeds_member_tier")
          ? tr.clearanceTooHighError
          : msg.includes("rename_requires_admin")
            ? tr.rename.notAllowedError
            : tr.saveError,
      );
      return false;
    } finally {
      setSaving(false);
    }
  }

  /**
   * Commit the header rename. The name is the workspace's own label for the
   * channel (`channels.display_name`), seeded from the platform on connect —
   * renaming here never touches the bot or team name on the platform side.
   * Owner / admin only, matching the route's `rename_requires_admin` gate.
   * Empty / unchanged drafts are dropped rather than sent: the route's zod
   * `displayName` is `min(1)`, so a blank submit would 400.
   */
  async function onRename(): Promise<void> {
    if (!canRename) {
      closeRename();
      return;
    }
    const next = nameDraft.trim();
    if (!next || next === channel.displayName) {
      closeRename();
      return;
    }
    if (await patch({ displayName: next })) closeRename();
  }

  function closeRename() {
    setRenaming(false);
    setRenameError(null);
    renameButton.current?.focus();
  }

  async function changeRouting(change: () => Promise<void>) {
    if (!canManageRouting || routingBusy) return;
    setRoutingBusy(true);
    setRoutingError(false);
    try {
      await change();
    } catch {
      // A lost acknowledgement may follow a committed change. Read back once.
      setRoutingError(true);
      try {
        await onRoutingChanged();
      } catch {
        // Keep the existing controls and the local error while offline.
      }
    } finally {
      setRoutingBusy(false);
    }
  }

  function assign(assistantId: string | null, surface: string | null) {
    if (!assistantId || !assistantItems.has(assistantId)) return;
    if (surface === "" || (surface === null && assistantId === defaultRoute?.assistantId)) return;
    void changeRouting(async () => {
      const saved = surface && destination.memberId
        ? await attachChannelAssistant(workspaceId, channel.id, assistantId, surface, undefined, destination.memberId)
        : await attachChannelAssistant(workspaceId, channel.id, assistantId, surface);
      await onRoutingChanged(saved);
      if (surface !== null) {
        setAttachAssistantId("");
        setDestination({ id: "" });
      }
    });
  }

  function assistantPicker(value: string | null, label: string, onSelect: (next: string | null) => void, inline = false) {
    return (
      <Select
        value={value}
        items={Object.fromEntries(assistantItems)}
        disabled={routingBusy || !assistants.length}
        onValueChange={onSelect}
      >
        <SelectTrigger aria-label={label} size="sm" className={cn(
          "min-h-11 w-full min-w-0 text-[16px] md:min-h-8 md:text-sm",
          inline && "w-fit max-w-full border-transparent bg-transparent px-1.5 max-md:text-sm md:text-[13px] dark:bg-transparent",
        )}>
          <SelectValue className="truncate" placeholder={tr.attachAssistantPlaceholder} />
        </SelectTrigger>
        <SelectContent align="start" alignItemWithTrigger={false} className={CHANNEL_SELECT_POPUP}>
          {assistants.map((a) => (
            <SelectItem key={a.id} value={a.id}>{a.name}</SelectItem>
          ))}
        </SelectContent>
      </Select>
    );
  }

  function routeActions(route: ChannelAssistant) {
    return (
      <div className="flex shrink-0 items-center gap-0.5">
        <RoutingModelPicker
          key={route.id}
          workspaceId={workspaceId}
          routing={route}
          disabled={routingBusy}
          onChange={(modelAlias) => changeRouting(async () => {
            const saved = await updateChannelAssistant(workspaceId, channel.id, route.id, { modelAlias });
            await onRoutingChanged(saved);
          })}
        />
        <button
          type="button"
          disabled={routingBusy}
          onClick={() => void changeRouting(async () => {
            await detachChannelAssistant(workspaceId, channel.id, route.id);
            await onRoutingChanged();
          })}
          title={tr.detach}
          className="inline-flex size-11 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50 md:size-8 [@media(pointer:coarse)]:size-11"
        >
          <X className="size-3.5" aria-hidden />
          <span className="sr-only">{tr.detach}</span>
        </button>
      </div>
    );
  }

  async function onSyncSlashCommands(): Promise<void> {
    if (slashCommandSyncInFlight.current) return;
    slashCommandSyncInFlight.current = true;
    setSlashCommandSyncState({ status: "pending" });
    try {
      const result = await syncChannelSlashCommands(workspaceId, channel.id);
      setSlashCommandSyncState({ status: "success", ...result });
    } catch {
      setSlashCommandSyncState({ status: "error" });
    } finally {
      slashCommandSyncInFlight.current = false;
    }
  }

  const ingestOn = channel.enabledCapabilities.includes("ingest");
  const statusActive = channel.status === "active";
  const platform = tr.platforms[channel.channelType];
  const hasGenericConfig = channel.integrationId && (
    channel.channelType === "slack" ||
    channel.channelType === "telegram" ||
    channel.channelType === "discord" ||
    channel.channelType === "feishu" ||
    channel.channelType === "msteams" ||
    channel.channelType === "wechat" ||
    channel.channelType === "custom" ||
    isCloud
  );
  const surfaceNames = new Map((channel.config?.seenChats ?? []).flatMap((chat) => {
    const name = chat.chatTitle || chat.chatId;
    return [
      [chat.chatId, name] as const,
      ...(chat.topics ?? []).map((topic) => [
        chat.chatId + ":topic:" + topic.topicId,
        name + " / " + (topic.name || topic.topicId),
      ] as const),
    ];
  }));

  const syncCommands = (
    <div className="flex flex-wrap items-center gap-3">
      <button
        type="button"
        onClick={() => void onSyncSlashCommands()}
        disabled={slashCommandSyncState.status === "pending"}
        className={DETAIL_BUTTON}
      >
        {slashCommandSyncState.status === "pending" ? tr.slashCommands.syncing : tr.slashCommands.sync}
      </button>
      {slashCommandSyncState.status === "success" ? (
        <span className="text-xs text-muted-foreground" role="status">
          {format(tr.slashCommands.success, {
            commandCount: slashCommandSyncState.commandCount,
            omittedCount: slashCommandSyncState.omittedCount,
          })}
        </span>
      ) : slashCommandSyncState.status === "error" ? (
        <span className="text-xs text-destructive" role="alert">{tr.slashCommands.error}</span>
      ) : null}
    </div>
  );

  return (
    <div className="min-w-0">
      <header className="flex flex-wrap items-start gap-x-2.5 gap-y-2 sm:gap-x-3">
        <div
          aria-hidden
          className="grid size-10 shrink-0 place-items-center rounded-xl bg-muted text-muted-foreground sm:size-12 [&_svg]:size-6"
        >
          <ChannelTypeIcon type={channel.channelType} />
        </div>
        <div className="min-w-[5rem] flex-1">
          <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
            <h2 className="min-w-0 break-words text-lg font-semibold tracking-tight sm:text-xl">
              {channel.displayName}
            </h2>
            <span className={cn(
              "inline-flex items-center gap-1.5 text-xs font-medium",
              statusActive ? "text-emerald-700 dark:text-emerald-400" : "text-amber-700 dark:text-amber-400",
            )}>
              <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-current" />
              {tr.status[channel.status]}
            </span>
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <span>{platform}</span>
            {channel.enabledCapabilities.length > 0 && (
              <ul className="flex flex-wrap gap-x-2 gap-y-1 border-s border-border ps-2" aria-label={tr.capabilitiesLabel}>
                {CAPABILITIES.filter((cap) => channel.enabledCapabilities.includes(cap)).map((cap) => (
                  <li key={cap}>{tr.capability[cap]}</li>
                ))}
              </ul>
            )}
          </div>
        </div>
        <div className="flex shrink-0">
          {canRename && (
            <button
              ref={renameButton}
              type="button"
              onClick={() => {
                if (renaming) {
                  if (!saving) closeRename();
                  return;
                }
                setNameDraft(channel.displayName);
                setRenameError(null);
                setRenaming(true);
                if (!isPhoneViewport()) requestAnimationFrame(() => nameInput.current?.focus());
              }}
              aria-label={tr.rename.action}
              aria-expanded={renaming}
              title={tr.rename.action}
              className={DETAIL_ICON_BUTTON}
            >
              <Pencil className="size-4" aria-hidden />
            </button>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger
              type="button"
              aria-label={copy.actions}
              title={copy.actions}
              aria-busy={deleting}
              disabled={deleting}
              className={DETAIL_ICON_BUTTON}
            >
              <Ellipsis className="size-5" aria-hidden />
            </DropdownMenuTrigger>
            <DropdownMenuContent className="max-w-[calc(100vw-1rem)]">
              <DropdownMenuItem
                variant="destructive"
                onClick={() => void onDisconnect()}
                className="min-h-11 md:min-h-8 [@media(pointer:coarse)]:min-h-11"
              >
                <Unplug className="size-4" aria-hidden />
                {tr.disconnect.cta}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </header>
      {deleting && <p role="status" className="mt-2 text-sm text-muted-foreground">{tr.disconnect.confirming}</p>}
      {deleteError && <p role="alert" className="mt-2 text-sm text-destructive">{tr.disconnect.error}</p>}
      {renaming && canRename && (
        <form
          className="mt-4 space-y-2 rounded-lg border border-border p-3"
          onSubmit={(e) => {
            e.preventDefault();
            void onRename();
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape" && !saving) {
              e.preventDefault();
              closeRename();
            }
          }}
        >
          <p className="text-sm text-muted-foreground">{tr.rename.hint}</p>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <input
              ref={nameInput}
              value={nameDraft}
              onChange={(e) => setNameDraft(e.target.value)}
              disabled={saving}
              maxLength={200}
              placeholder={tr.rename.placeholder}
              aria-label={tr.rename.placeholder}
              className="min-h-11 min-w-0 flex-1 basis-36 rounded-lg border border-border bg-background px-2.5 py-1.5 text-[16px] focus:border-ring focus:outline-none md:min-h-8 md:text-sm"
            />
            <button type="button" onClick={closeRename} disabled={saving} className={DETAIL_BUTTON}>
              {tr.rename.cancel}
            </button>
            <button type="submit" disabled={saving || !nameDraft.trim()} className={cn(DETAIL_BUTTON, "border-transparent bg-action text-action-foreground hover:bg-action/85")}>
              {saving ? tr.saving : tr.rename.save}
            </button>
          </div>
          {renameError && <p role="alert" className="text-sm text-destructive">{renameError}</p>}
        </form>
      )}

      <Tabs.Root
        value={activeTab}
        onValueChange={(value) => {
          const next = tabs.find(({ id }) => id === value)?.id;
          if (!next) return;
          setTab(next);
          setVisitedTabs((prev) => prev.includes(next) ? prev : [...prev, next]);
        }}
        className="@container mt-4 min-w-0 sm:mt-5"
      >
        <Tabs.List aria-label={copy.navigation} className="flex min-w-0 gap-x-2.5 overflow-x-auto border-b border-border @min-[22rem]:gap-x-4 @min-[36rem]:gap-x-6">
          {tabs.map(({ id, label, Icon }) => (
            <Tabs.Tab
              key={id}
              value={id}
              onFocus={(event) => {
                const tabList = event.currentTarget.parentElement;
                if (tabList && tabList.scrollWidth > tabList.clientWidth) {
                  event.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" });
                }
              }}
              className="inline-flex min-h-11 min-w-11 shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 border-transparent py-2 text-start text-sm text-muted-foreground hover:text-foreground data-[active]:border-foreground data-[active]:font-semibold data-[active]:text-foreground md:min-h-9 md:min-w-8 [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11"
            >
              <Icon className="hidden size-4 shrink-0 @min-[36rem]:block" aria-hidden />
              {label}
            </Tabs.Tab>
          ))}
        </Tabs.List>

        <Tabs.Panel value="reply" keepMounted className="min-w-0 space-y-4 pt-3 sm:pt-4">
          {!channel.integrationId && !isEmail && !isLinkedWhatsApp && !isCloud && channel.channelType !== "custom" && (
            <p className="text-sm text-muted-foreground">{copy.replyUnavailable}</p>
          )}
          {hasGenericConfig && (
            <ChannelConfigSection
              workspaceId={workspaceId}
              channel={channel}
              canManageAuthority={canRename}
              onUpdated={onUpdated}
              accessSlot={!isEmail && !isLinkedWhatsApp ? accessSlot : null}
              assistantName={assistantName}
            />
          )}
          {channel.channelType === "slack" && (
            <details className={DETAIL_DISCLOSURE}>
              <summary className={DETAIL_SUMMARY}>
                <Settings2 className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                {copy.slackConnection}
                <ChevronDown className="ms-auto size-4 shrink-0 group-open:rotate-180" aria-hidden />
              </summary>
              <div className="space-y-4 pb-2">
                <div className="flex items-center justify-between gap-4">
                  <span className="text-sm">{tr.ingestToggle}</span>
                  <Switch
                    checked={ingestOn}
                    aria-label={tr.ingestToggle}
                    disabled={saving}
                    onCheckedChange={(checked) => void patch({
                      enabledCapabilities: checked
                        ? [...channel.enabledCapabilities, "ingest"]
                        : channel.enabledCapabilities.filter((capability) => capability !== "ingest"),
                    })}
                  />
                </div>
                {importError && <p role="alert" className="text-sm text-destructive">{importError}</p>}
                <section className="min-w-0 space-y-2 rounded-lg bg-muted/50 p-3">
                  <h3 className="text-sm font-medium">{tr.add.slackWebhookTitle}</h3>
                  <p className="text-sm text-muted-foreground">{tr.add.slackWebhookHint}</p>
                  <code className="block select-all break-all rounded-md bg-background px-2 py-1.5 font-mono text-xs">
                    {slackWebhookUrl}
                  </code>
                  <button
                    type="button"
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(slackWebhookUrl);
                        setWebhookCopyState("copied");
                      } catch {
                        setWebhookCopyState("error");
                      }
                    }}
                    className={DETAIL_BUTTON}
                  >
                    {webhookCopyState === "copied" ? tr.add.copied : tr.add.copyWebhook}
                  </button>
                  {webhookCopyState === "error" && (
                    <p className="text-xs text-destructive" role="alert">{tr.add.slackWebhookCopyError}</p>
                  )}
                </section>
              </div>
            </details>
          )}
          {channel.channelType === "discord" && channel.integrationId && syncCommands}
          {channel.channelType === "telegram" && channel.integrationId && (
            <>
              <details className={DETAIL_DISCLOSURE}>
                <summary className={DETAIL_SUMMARY}>
                  <Terminal className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  {copy.commands}
                  <ChevronDown className="ms-auto size-4 shrink-0 group-open:rotate-180" aria-hidden />
                </summary>
                {syncCommands}
              </details>
              <ChannelRecordingsPanel workspaceId={workspaceId} channelId={channel.id} />
            </>
          )}
          {channel.channelType === "custom" && <CustomBridgeSection workspaceId={workspaceId} channel={channel} />}
          {isLinkedWhatsApp && (
            <WhatsappCardSection
              workspaceId={workspaceId}
              accessSlot={accessSlot}
              assistantName={assistantName}
              onChatChanged={onLinkedWhatsAppChatChanged}
              canManage={canManageRouting}
            />
          )}
          {isCloud && (
            <WhatsAppCloudGroupsSection
              workspaceId={workspaceId}
              channelId={channel.id}
              assistantName={assistantName}
              repliesEnabled={statusActive && channel.enabledCapabilities.includes("chat")}
            />
          )}
          {isEmail && (
            <EmailInboxSection
              workspaceId={workspaceId}
              channel={channel}
              inbox={emailInbox}
              assistants={assistants}
              onChannelUpdated={onUpdated}
              accessSlot={accessSlot}
              routingSlot={routingSlot}
              onChanged={async () => {
                await onEmailChanged?.();
                await onRoutingChanged();
              }}
            />
          )}
        </Tabs.Panel>

        <Tabs.Panel value="access" keepMounted className="min-w-0 space-y-1 pt-2 sm:pt-3">
          {visitedTabs.includes("access") && (
            <>
              <div ref={setAccessSlot} className="empty:hidden" />
              {isCloud && <WhatsAppCloudChatSection phoneNumber={channel.config?.whatsappDisplayPhoneNumber ?? null} />}
              <div className="border-b border-border pb-1">
                <ChannelSettingRow label={copy.clearance} help={copy.clearanceHint} compact>
                  <Select
                    items={CLEARANCES.map((c) => ({ value: c, label: tr.clearance[c] }))}
                    value={channel.clearance}
                    disabled={saving}
                    onValueChange={(v) => {
                      if (v && v !== channel.clearance) void patch({ clearance: v as ChannelClearance });
                    }}
                  >
                    <SelectTrigger aria-label={copy.clearance} size="sm" className={ACCESS_PICKER}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent align="end" alignItemWithTrigger={false} className={CHANNEL_SELECT_POPUP}>
                      {CLEARANCES.filter((c) => clearanceRank(c) <= clearanceRank(myClearance) || c === channel.clearance).map((c) => (
                        <SelectItem key={c} value={c}>{tr.clearance[c]}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </ChannelSettingRow>
                {accessError && <p role="alert" className="mt-2 text-sm text-destructive">{accessError}</p>}
              </div>
              {channel.integrationId && !isEmail && (
                <DeliveryAudienceSection
                  workspaceId={workspaceId}
                  channel={channel}
                  canManage={canManageAudiences}
                  onUpdated={onUpdated}
                />
              )}
            </>
          )}
        </Tabs.Panel>

        {hasRouting && (
          <Tabs.Panel value="routing" keepMounted className="min-w-0 pt-3 sm:pt-4">
            {visitedTabs.includes("routing") && (isEmail ? (
              <div ref={setRoutingSlot} />
            ) : (
              <section className="space-y-4" aria-busy={routingBusy}>
                <h3 className="sr-only">{tr.routingTitle}</h3>
                {(canManageRouting || defaultRoute) && (
                  <div>
                    <h4 className="mb-1 text-sm font-semibold">{tr.add.defaultAssistantLabel}</h4>
                    <div className="flex min-w-0 items-center gap-1 border-b border-border">
                      <Bot className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                      <div className="min-w-0 flex-1">
                        {canManageRouting
                          ? assistantPicker(defaultRoute?.assistantId ?? null, tr.add.defaultAssistantLabel, (id) => assign(id, null), true)
                          : <span className="block min-h-8 truncate px-1.5 py-1.5 text-sm" title={assistantName}>{assistantName}</span>}
                      </div>
                      {canManageRouting && defaultRoute && routeActions(defaultRoute)}
                    </div>
                  </div>
                )}
                {(canOverride || overrides.length > 0) && (
                  <div>
                    <h4 className="mb-1 text-sm font-semibold">{tr.chatOverrides}</h4>
                    {overrides.map((route) => {
                      const surfaceId = route.externalSurfaceId!;
                      const chat = feishuChats?.get(surfaceId);
                      const name = chat?.label ?? surfaceNames.get(surfaceId);
                      return (
                        <div key={route.id} className="border-b border-border py-1">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <MessagesSquare className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                            <div className="min-w-0 flex-1 py-1">
                              <div className="flex min-w-0 items-center gap-2">
                                <p className="truncate text-sm font-medium" title={name ?? surfaceId}>{name ?? surfaceId}</p>
                                {chat?.badge && <span className="shrink-0 text-xs text-muted-foreground">{chat.badge}</span>}
                              </div>
                              <p className="truncate text-xs text-muted-foreground" title={assistantItems.get(route.assistantId)}>
                                {assistantItems.get(route.assistantId)}
                              </p>
                            </div>
                            {canManageRouting && routeActions(route)}
                          </div>
                          {name && name !== surfaceId && (
                            <details className="group ms-5.5">
                              <summary className="flex min-h-11 w-fit cursor-pointer list-none items-center gap-1 rounded text-xs text-muted-foreground md:min-h-7 [&::-webkit-details-marker]:hidden">
                                <ChevronRight className="size-3 group-open:rotate-90" aria-hidden />
                                {copy.conversationId}
                              </summary>
                              <code className="block break-all pb-1 text-xs text-muted-foreground">{surfaceId}</code>
                            </details>
                          )}
                        </div>
                      );
                    })}
                    {canOverride && (
                      <details className="group [&_summary::-webkit-details-marker]:hidden">
                        <summary className={cn(DETAIL_SUMMARY, "w-fit gap-1.5 text-[13px] text-muted-foreground")}>
                          <Plus className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                          {copy.addOverride}
                          <ChevronDown className="size-3.5 shrink-0 group-open:rotate-180" aria-hidden />
                        </summary>
                        {feishuChats && <p className="mb-2 text-xs text-muted-foreground">{copy.feishuLinkHint}</p>}
                        <div className="flex flex-col gap-2 pb-2 @min-[31rem]:flex-row @min-[31rem]:items-center">
                          <SurfaceInput channel={channel} value={attachSurface} disabled={routingBusy}
                            feishuChats={feishuChats}
                            onChange={(id) => setDestination({ id, memberId: feishuChats?.get(id.trim())?.memberId })} />
                          <div className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-2">
                            <div className="min-w-0 flex-1 basis-28">
                              {assistantPicker(selectedOverride, tr.chatOverrides, (id) => setAttachAssistantId(id ?? ""))}
                            </div>
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={() => assign(selectedOverride, attachSurface.trim())}
                              disabled={!selectedOverride || !validSurface || routingBusy}
                              className="shrink-0 px-2 text-sm"
                            >
                              {tr.attachSubmit}
                            </Button>
                          </div>
                        </div>
                      </details>
                    )}
                  </div>
                )}
                {canManageRouting && routingError && <p role="alert" className="text-sm text-destructive">{tr.routingSaveError}</p>}
              </section>
            ))}
          </Tabs.Panel>
        )}

        {hasIdentity && (
          <Tabs.Panel value="identity" keepMounted className="min-w-0 pt-3 sm:pt-4">
            {visitedTabs.includes("identity") && <ChannelIdentityFooter channel={channel} workspaceId={workspaceId} />}
          </Tabs.Panel>
        )}
      </Tabs.Root>
    </div>
  );
}

export function WhatsAppCloudGroupsSection({
  workspaceId,
  channelId,
  assistantName,
  repliesEnabled,
}: {
  workspaceId: string;
  channelId: string;
  assistantName?: string;
  repliesEnabled?: boolean;
}) {
  const t = useT();
  const copy = t.studioPage.channels.whatsappCloudGroups;
  const [groups, setGroups] = useState<WhatsAppCloudGroup[]>([]);
  const [subject, setSubject] = useState("");
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [createError, setCreateError] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [copyErrorId, setCopyErrorId] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const createButton = useRef<HTMLButtonElement>(null);
  const createEditorId = useId();
  const groupRevision = useRef(0);

  const refresh = useCallback(async (quiet = false) => {
    const revision = groupRevision.current;
    if (!quiet) setLoading(true);
    try {
      const next = await listWhatsAppCloudGroups(workspaceId, channelId);
      if (revision !== groupRevision.current) return;
      setGroups(next);
      setLoadError(false);
    } catch {
      if (!quiet) setLoadError(true);
    } finally {
      if (!quiet) setLoading(false);
    }
  }, [workspaceId, channelId]);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh(true);
    }, 5_000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  async function createGroup(): Promise<void> {
    const nextSubject = subject.trim();
    if (!nextSubject || creating) return;
    setCreating(true);
    setCreateError(false);
    try {
      const group = await createWhatsAppCloudGroup(workspaceId, channelId, nextSubject);
      groupRevision.current += 1;
      setGroups((current) => [group, ...current.filter((item) => item.id !== group.id)]);
      setSubject("");
      setCreateOpen(false);
      createButton.current?.focus();
    } catch {
      setCreateError(true);
    } finally {
      setCreating(false);
    }
  }

  async function copyInvite(group: WhatsAppCloudGroup): Promise<void> {
    if (!group.inviteLink) return;
    setCopyErrorId(null);
    try {
      await navigator.clipboard.writeText(group.inviteLink);
      setCopiedId(group.id);
      window.setTimeout(() => setCopiedId((current) => current === group.id ? null : current), 1_500);
    } catch {
      setCopyErrorId(group.id);
    }
  }

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-x-2">
        <div className="flex min-w-0 items-center gap-1">
          <h3 className="text-sm font-semibold">{copy.title}</h3>
          <ChannelSettingHelp label={copy.title}>
            <div className="space-y-2">
              <p>{t.studioPage.channels.add.whatsappCloudConnectedDetail}</p>
              <p>{copy.hint}</p>
            </div>
          </ChannelSettingHelp>
        </div>
        <button ref={createButton} type="button" aria-expanded={createOpen} aria-controls={createEditorId}
          onClick={() => setCreateOpen((open) => !open)}
          className="inline-flex min-h-11 shrink-0 items-center gap-2 rounded-md px-1.5 text-sm font-medium hover:bg-muted md:min-h-8">
          <Plus className="size-4" aria-hidden />{copy.createAction}
        </button>
      </div>
      <p className="text-sm text-muted-foreground">{copy.privacyNote}</p>
      <div id={createEditorId} hidden={!createOpen} className="space-y-2 rounded-lg border border-border p-3">
        <form
          className="flex flex-col gap-2 sm:flex-row"
          onSubmit={(event) => {
            event.preventDefault();
            void createGroup();
          }}
        >
          <input
            type="text"
            value={subject}
            maxLength={128}
            aria-label={copy.subjectLabel}
            placeholder={copy.subjectPlaceholder}
            onChange={(event) => setSubject(event.target.value)}
            disabled={creating}
            className="min-h-11 min-w-0 flex-1 rounded-md border border-input bg-background px-3 text-[16px] focus:outline-none focus:ring-1 focus:ring-ring disabled:opacity-50 md:min-h-9 md:text-sm"
          />
          <button
            type="submit"
            disabled={creating || !subject.trim()}
            className="min-h-11 rounded-md bg-action px-3 text-sm font-medium text-action-foreground disabled:opacity-50 md:min-h-9"
          >
            {creating ? copy.creatingAction : copy.createAction}
          </button>
        </form>
        {createError && <p className="text-sm text-destructive" role="alert">{copy.createError}</p>}
      </div>
      {loading ? (
        <p className="text-sm text-muted-foreground">{copy.loading}</p>
      ) : loadError ? (
        <p className="text-sm text-destructive" role="alert">{copy.loadError}</p>
      ) : groups.length === 0 ? (
        <p className="text-sm text-muted-foreground">{copy.empty}</p>
      ) : (
        <ul className="space-y-2">
          {groups.map((group) => (
            <li key={group.id} className="space-y-2 rounded-lg border border-border px-3 py-2">
              <div className="flex flex-wrap items-center gap-2">
                <div className="min-w-0 flex-1">
                  <div className="break-words text-sm font-medium">{group.subject}</div>
                  <div className={cn("text-xs", group.status === "failed" ? "text-destructive" : "text-muted-foreground")}>
                    {copy.status[group.status]}
                  </div>
                </div>
                {group.status === "active" && group.inviteLink && (
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => void copyInvite(group)}
                      className="min-h-11 rounded-md border border-border px-3 text-sm font-medium hover:bg-muted md:min-h-9"
                    >
                      {copiedId === group.id ? copy.copied : copy.copyInvite}
                    </button>
                    <a
                      href={group.inviteLink}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex min-h-11 items-center gap-1 rounded-md px-2 text-sm font-medium hover:bg-muted md:min-h-9"
                    >
                      {copy.openInvite}
                      <ExternalLink className="h-3 w-3" aria-hidden />
                    </a>
                  </div>
                )}
              </div>
              {copyErrorId === group.id && <p className="text-sm text-destructive" role="alert">{copy.copyInviteError}</p>}
              {group.providerGroupId && <details className="text-xs text-muted-foreground">
                <summary className="min-h-11 cursor-pointer py-2 md:min-h-8">{copy.details}</summary>
                <code className="block break-all">{group.providerGroupId}</code>
              </details>}
            </li>
          ))}
        </ul>
      )}
      {repliesEnabled !== undefined && <ChannelMessagePreview kind="whatsappBusiness"
        assistantName={assistantName} replies={repliesEnabled && Boolean(assistantName)} />}
    </section>
  );
}

/**
 * Per-routing model picker. Patches `channel_assistants.model_alias` so each
 * routed surface can run on its own LLM tier (migration 197). Hosted Pro is
 * gated behind the Pro plan and Max behind Pro+Max; OSS has no plans. The
 * backend re-validates the same edition-aware policy.
 *
 * Gates on the *workspace* plan (billing is per-workspace, migration 143) —
 * the legacy `users.plan` cookie field is stale post-migration and would
 * lock out members of a paid workspace whose own user row is still 'free'.
 */
function RoutingModelPicker({
  workspaceId,
  routing,
  disabled,
  onChange,
}: {
  workspaceId: string;
  routing: ChannelAssistant;
  disabled: boolean;
  onChange: (value: ChannelModelAlias) => void;
}) {
  const t = useT();
  const { workspaces } = useWorkspaces();
  const plan = workspaces.find((w) => w.id === workspaceId)?.plan ?? "free";
  const capabilities = deploymentCapabilities();
  const proDisabled = modelTierPlanGateApplies(capabilities, plan, "pro");
  const maxDisabled = modelTierPlanGateApplies(capabilities, plan, "max");
  const tr = t.studioPage.channels;
  return (
    <Select
      items={[
        { value: "standard", label: tr.routingModelStandard },
        { value: "pro", label: tr.routingModelPro },
        { value: "max", label: tr.routingModelMax },
      ]}
      value={routing.modelAlias}
      disabled={disabled}
      onValueChange={(v) => {
        if (v !== routing.modelAlias && (v === "standard" || v === "pro" || v === "max")) onChange(v);
      }}
    >
      <SelectTrigger aria-label={tr.routingModelLabel} size="sm" className="min-h-11 w-fit gap-1 border-transparent bg-transparent px-1.5 text-muted-foreground max-md:text-[13px] md:min-h-8 md:text-[13px] dark:bg-transparent">
        <SelectValue />
      </SelectTrigger>
      <SelectContent side="bottom" align="end" alignItemWithTrigger={false} className={CHANNEL_SELECT_POPUP}>
        <SelectItem value="standard">{tr.routingModelStandard}</SelectItem>
        <SelectItem value="pro" disabled={proDisabled}>
          <span className="flex items-center gap-1.5">
            {tr.routingModelPro}
            {proDisabled && (
              <span className="rounded-sm bg-muted px-1 py-px text-[9px] font-medium uppercase tracking-wide text-muted-foreground">
                {tr.routingModelLocked}
              </span>
            )}
          </span>
        </SelectItem>
        <SelectItem value="max" disabled={maxDisabled}>
          <span className="flex items-center gap-1.5">
            {tr.routingModelMax}
            {maxDisabled && (
              <span className="rounded-sm bg-muted px-1 py-px text-[9px] font-medium uppercase tracking-wide text-muted-foreground">
                {tr.routingModelLocked}
              </span>
            )}
          </span>
        </SelectItem>
      </SelectContent>
    </Select>
  );
}

const FEISHU_CHAT_ID = /^oc_[A-Za-z0-9]+$/;

/**
 * Surface picker for assistant routing. Use the provider's seen-chat catalog
 * when available. Non-Telegram providers also accept an exact destination ID.
 *
 * Forum chats are only addressable at topic granularity — every message in a
 * forum carries a `message_thread_id`, so the bare chat id never matches in
 * `channel_assistants.external_surface_id`. Non-forum chats use the bare id.
 */
function SurfaceInput({
  channel,
  feishuChats,
  value,
  onChange,
  disabled,
}: {
  channel: Channel;
  feishuChats?: ReadonlyMap<string, SearchableSelectItem>;
  value: string;
  onChange: (v: string) => void;
  disabled: boolean;
}) {
  const t = useT();
  const tr = t.studioPage.channels;
  const isTelegram = channel.channelType === "telegram";

  const surfaceItems = useMemo<SearchableSelectItem[] | null>(() => {
    if (feishuChats?.size) return Array.from(feishuChats.values());
    const seen = channel.config?.seenChats ?? [];
    if (seen.length === 0) return null;
    const items: SearchableSelectItem[] = [];
    for (const chat of seen) {
      const chatTitle =
        chat.chatTitle ??
        format(tr.config.overridesChatFallback, { id: chat.chatId });
      if (chat.isForum) {
        for (const topic of chat.topics ?? []) {
          const topicName =
            topic.name ??
            format(tr.config.overridesTopicFallback, { id: topic.topicId });
          const surfaceId = `${chat.chatId}:topic:${topic.topicId}`;
          items.push({
            value: surfaceId,
            label: `${chatTitle} › ${topicName}`,
            hint: surfaceId,
          });
        }
      } else {
        items.push({
          value: chat.chatId,
          label: chatTitle,
          hint: chat.chatId,
        });
      }
    }
    return items;
  }, [channel.config?.seenChats, feishuChats, tr]);

  if (surfaceItems !== null) {
    const items = value && !surfaceItems.some((item) => item.value === value)
      ? [...surfaceItems, { value, label: value }]
      : surfaceItems;
    return (
      <div className="min-w-0 flex-1 sm:basis-36">
        <SearchableSelect
          value={value}
          onValueChange={onChange}
          items={items}
          disabled={disabled}
          className="max-md:min-h-11"
          popupClassName={feishuChats ? "max-md:[&_[role=option]]:min-h-11 max-md:[&_input]:text-base" : undefined}
          aria-label={feishuChats ? tr.detail.feishuSearch : tr.attachSurfacePlaceholder}
          placeholder={feishuChats ? tr.detail.feishuSearch : tr.attachSurfacePlaceholder}
          searchPlaceholder={feishuChats ? tr.detail.feishuSearch : tr.attachSurfaceSearchPlaceholder}
          searchValue={Boolean(feishuChats)}
          emptyMessage={feishuChats ? tr.detail.feishuEmpty : undefined}
          onCreate={isTelegram ? undefined : onChange}
          createLabel={(id) => feishuChats && !FEISHU_CHAT_ID.test(id)
            ? null : format(tr.detail.useConversationId, { id })}
        />
      </div>
    );
  }

  return (
    <input
      aria-label={tr.attachSurfacePlaceholder}
      className="min-h-11 min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1 text-[16px] disabled:opacity-50 sm:basis-36 md:min-h-8 md:text-sm"
      disabled={disabled}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={tr.attachSurfacePlaceholder}
    />
  );
}

/**
 * Per-integration behavior config for a messaging channel — the
 * `channel_integrations.config` JSONB. Edits PATCH
 * `/workspaces/:id/channels/:id/config`; the server merges each patch into the
 * stored config. See docs/architecture/channels/adapter-pattern.md.
 */
export function ChannelConfigSection({
  workspaceId,
  channel,
  canManageAuthority = false,
  onUpdated,
  accessSlot,
  assistantName,
}: {
  workspaceId: string;
  channel: Channel;
  canManageAuthority?: boolean;
  onUpdated: (c: Channel) => void;
  accessSlot?: HTMLDivElement | null;
  assistantName?: string;
}) {
  const t = useT();
  const cfg = t.studioPage.channels.config;
  const accessLabelId = useId();
  const kind = channel.channelType;
  const isSlack = kind === "slack";
  const isTelegram = kind === "telegram";
  const isFeishu = kind === "feishu";
  const isWhatsAppCloud = kind === "whatsapp" && channel.integrationProvider === "cloud_api";
  const canConfigureMention = isSlack || isTelegram || isFeishu || kind === "custom";
  const canConfigureThread = isSlack || isFeishu;
  const canConfigureReaction = canConfigureThread || isTelegram;
  const hasAccess = canConfigureMention || kind === "discord" || isWhatsAppCloud;
  const [config, setConfig] = useState<ChannelIntegrationConfig>(channel.config ?? {});
  const [optimisticPatch, setOptimisticPatch] = useState<Partial<ChannelIntegrationConfig>>();
  const [operation, setOperation] = useState<{
    section: "reply" | "access";
    pending: boolean;
  }>();
  const inFlight = useRef(false);
  const [previewLocation, setPreviewLocation] = useState<RequireMentionOverride>();

  useEffect(() => {
    setConfig(channel.config ?? {});
  }, [channel.config]);

  async function save(
    section: "reply" | "access",
    patch: Omit<ChannelConfigPatch, "deliveryAudienceBindings">,
  ): Promise<boolean> {
    if (inFlight.current) return false;
    inFlight.current = true;
    setOptimisticPatch(patch);
    setOperation({ section, pending: true });
    try {
      const updated = await updateChannelConfig(workspaceId, channel.id, patch);
      setConfig(updated.config ?? {});
      onUpdated(updated);
      setOperation(undefined);
      return true;
    } catch {
      setOperation({ section, pending: false });
      return false;
    } finally {
      inFlight.current = false;
      setOptimisticPatch(undefined);
    }
  }

  const current = { ...config, ...optimisticPatch };
  const saving = operation?.pending ?? false;
  const accessMode: Exclude<UserAccessMode, "group_members"> =
    current.userAccessMode === "allowlist" || current.userAccessMode === "blocklist"
    || current.userAccessMode === "allow_all"
    ? current.userAccessMode
    : isWhatsAppCloud ? "allowlist" : "allow_all";
  const isBlocklist = accessMode === "blocklist";
  const accessIds = isBlocklist ? current.blockedUserIds ?? [] : current.allowedUserIds ?? [];
  const canEditAllowlist = !current.allowTrustedGuestFullAccess || canManageAuthority;

  function saveAccessIds(ids: string[]): Promise<boolean> {
    return save("access", isBlocklist ? { blockedUserIds: ids } : { allowedUserIds: ids });
  }

  async function setTrustedGuestFullAccess(next: boolean): Promise<void> {
    if (!canManageAuthority) return;
    if (next) {
      const approved = await confirmDialog({
        title: cfg.trustedGuestFullAccessConfirmTitle,
        description: cfg.trustedGuestFullAccessConfirmDescription,
        confirmLabel: cfg.trustedGuestFullAccessConfirmAction,
        cancelLabel: cfg.trustedGuestFullAccessConfirmCancel,
      });
      if (!approved) return;
    }
    await save("access", { allowTrustedGuestFullAccess: next });
  }

  const accessModeOptions = {
    allow_all: isTelegram ? cfg.accessLinkedTelegram : cfg.accessAllowAll,
    allowlist: isTelegram ? cfg.accessAllowlistTelegram : cfg.accessAllowlist,
    blocklist: cfg.accessBlocklist,
  };
  const allowAllHints = {
    slack: cfg.accessAllDescSlack,
    telegram: cfg.accessAllDescTelegram,
    discord: cfg.accessAllDescDiscord,
    feishu: cfg.accessAllDescFeishu,
    custom: cfg.accessAllDescCustom,
    whatsapp: cfg.accessAllDescWhatsApp,
  };
  const accessHints = {
    allow_all: allowAllHints[kind as keyof typeof allowAllHints],
    allowlist: isTelegram ? cfg.accessAllowlistDescTelegram
      : isWhatsAppCloud ? cfg.accessAllowlistDescWhatsApp : cfg.accessAllowlistDesc,
    blocklist: isTelegram ? cfg.accessBlocklistDescTelegram
      : isWhatsAppCloud ? cfg.accessBlocklistDescWhatsApp : cfg.accessBlocklistDesc,
  };
  const senderIdFields = {
    slack: { placeholder: cfg.userIdPlaceholderSlack, hint: cfg.userIdHintSlack },
    telegram: { placeholder: cfg.userIdPlaceholderTelegram, hint: cfg.userIdHintTelegram },
    discord: { placeholder: cfg.userIdPlaceholderDiscord, hint: cfg.userIdHintDiscord },
    feishu: { placeholder: cfg.userIdPlaceholderFeishu, hint: cfg.userIdHintFeishu },
    custom: { placeholder: cfg.userIdPlaceholderCustom, hint: cfg.userIdHintCustom },
    whatsapp: { placeholder: cfg.userIdPlaceholderWhatsApp, hint: cfg.userIdHintWhatsApp },
  };
  const senderId = senderIdFields[kind as keyof typeof senderIdFields];
  const editingIdsDisabled = saving || (!isBlocklist && !canEditAllowlist);

  const operationStatus = (section: "reply" | "access") => operation?.section === section && (
    <p role={operation.pending ? "status" : "alert"} className={cn(
      "text-xs",
      operation.pending ? "text-muted-foreground" : "text-destructive",
    )}>
      {operation.pending ? t.studioPage.channels.saving : t.studioPage.channels.saveError}
    </p>
  );

  const accessPanel = hasAccess && (
    <div>
      <ChannelSettingRow
        label={isTelegram ? cfg.accessLabelTelegram : isWhatsAppCloud ? cfg.accessLabelWhatsApp : cfg.accessLabel}
        labelId={accessLabelId}
        help={accessHints[accessMode]}
        compact
      >
        <Select
          value={accessMode}
          items={accessModeOptions}
          disabled={saving || !canEditAllowlist}
          onValueChange={(value) => {
            if (value && value !== accessMode) void save("access", { userAccessMode: value as typeof accessMode });
          }}
        >
          <SelectTrigger
            size="sm"
            aria-labelledby={accessLabelId}
            className={ACCESS_PICKER}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="end" alignItemWithTrigger={false} className={CHANNEL_SELECT_POPUP}>
            {Object.entries(accessModeOptions).map(([value, label]) => (
              <SelectItem key={value} value={value}>{label}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </ChannelSettingRow>
      {accessMode !== "allow_all" && senderId && (
        <div className="space-y-2 pb-2">
          {accessIds.length > 0 && (
            <ul className="flex flex-wrap gap-1.5">
              {accessIds.map((id, index) => (
                <li key={`${id}-${index}`} className="flex min-w-0 items-center rounded-lg bg-muted ps-2 text-xs">
                  <span className="font-mono wrap-anywhere">{id}</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    disabled={editingIdsDisabled}
                    aria-label={format(cfg.removeUserLabel, { id })}
                    onClick={() => void saveAccessIds(accessIds.filter((_, i) => i !== index))}
                  >
                    <X aria-hidden="true" />
                  </Button>
                </li>
              ))}
            </ul>
          )}
          <form
            onSubmit={async (event) => {
              event.preventDefault();
              const input = event.currentTarget.elements.namedItem("accessUserId") as HTMLInputElement;
              const value = isWhatsAppCloud
                ? normalizeWhatsAppPhoneNumberInput(input.value)
                : input.value.trim();
              if (isWhatsAppCloud && !value) {
                input.setCustomValidity(cfg.userIdInvalidWhatsApp);
                input.reportValidity();
                return;
              }
              if (value && !accessIds.includes(value) && await saveAccessIds([...accessIds, value])) {
                input.value = "";
              }
            }}
            className="flex items-center gap-2"
          >
            <input
              name="accessUserId"
              type="text"
              inputMode={isWhatsAppCloud ? "tel" : undefined}
              disabled={editingIdsDisabled}
              onInput={(event) => event.currentTarget.setCustomValidity("")}
              aria-label={isWhatsAppCloud ? cfg.accessPhoneLabel : cfg.accessUserIdLabel}
              aria-describedby={`${accessLabelId}-sender-hint`}
              placeholder={senderId.placeholder}
              className="min-h-11 min-w-0 flex-1 rounded-md border border-border bg-background px-2.5 font-mono text-[16px] md:min-h-8 md:text-sm"
            />
            <Button type="submit" variant="outline" disabled={editingIdsDisabled}>
              {isBlocklist ? cfg.blockUser : cfg.addUser}
            </Button>
          </form>
          <p id={`${accessLabelId}-sender-hint`} className="text-xs text-muted-foreground">{senderId.hint}</p>
        </div>
      )}
      {isTelegram && accessMode === "allowlist" && (
        <>
          <ConfigToggle
            label={cfg.trustedGuestFullAccess}
            hint={current.allowTrustedGuestFullAccess ? cfg.trustedGuestFullAccessHint : undefined}
            help={current.allowTrustedGuestFullAccess ? undefined : cfg.trustedGuestFullAccessHint}
            compact
            checked={current.allowTrustedGuestFullAccess ?? false}
            disabled={saving || !canManageAuthority}
            onChange={(checked) => void setTrustedGuestFullAccess(checked)}
          />
          {!current.allowTrustedGuestFullAccess && (
            <ConfigToggle
              label={cfg.guestConnectorTools}
              help={cfg.guestConnectorToolsHint}
              compact
              checked={current.allowGuestConnectorTools ?? false}
              disabled={saving}
              onChange={(checked) => void save("access", { allowGuestConnectorTools: checked })}
            />
          )}
        </>
      )}
      {isFeishu && (
        <ConfigToggle
          label={cfg.assistantConnectorTools}
          help={cfg.assistantConnectorToolsHint}
          compact
          checked={current.allowAssistantConnectorTools ?? true}
          disabled={saving}
          onChange={(checked) => void save("access", { allowAssistantConnectorTools: checked })}
        />
      )}
      {isWhatsAppCloud && (
        <ConfigToggle
          label={cfg.whatsappAllowAllGroupMembers}
          help={cfg.whatsappAllowAllGroupMembersHint}
          compact
          checked={current.whatsappCloudAllowAllGroupMembers ?? false}
          disabled={saving}
          onChange={(checked) => void save("access", { whatsappCloudAllowAllGroupMembers: checked })}
        />
      )}
      {operationStatus("access")}
    </div>
  );

  const requireMention = current.requireMention ?? true;
  const replyInThread = canConfigureThread && (current.replyInThread ?? isFeishu);
  const hasPreviewOverride = !!previewLocation && current.requireMentionOverrides?.some((override) =>
    override.chatId === previewLocation.chatId
      && (override.topicId == null || override.topicId === previewLocation.topicId)
  );
  const previewMention = isTelegram && hasPreviewOverride ? !requireMention : requireMention;
  const chatEnabled = channel.status === "active" && channel.enabledCapabilities.includes("chat");
  const fixed = kind === "discord" || kind === "msteams" || kind === "wechat";
  const replyPanel = (canConfigureMention || fixed) && (
    <div>
      {canConfigureMention && (
        <ConfigToggle
          label={isSlack ? cfg.requireMentionInChannel : cfg.requireMentionInGroup}
          hint={
            isTelegram ? cfg.requireMentionHintTelegram
              : kind === "custom" ? cfg.requireMentionHintCustom
              : undefined
          }
          checked={requireMention}
          disabled={saving}
          onChange={(checked) => void save("reply", { requireMention: checked })}
        />
      )}
      {canConfigureThread && (
        <ConfigToggle
          label={cfg.replyInThread}
          checked={replyInThread}
          disabled={saving}
          onChange={(checked) => void save("reply", { replyInThread: checked })}
        />
      )}
      {isTelegram && (
        <TelegramMentionOverrides
          config={current}
          saving={saving}
          onChange={(next, location) => {
            setPreviewLocation(location);
            void save("reply", { requireMentionOverrides: next });
          }}
        />
      )}
      {canConfigureReaction && (
        <ChannelReactionSetting
          value={current.ackReaction ?? ""}
          disabled={saving}
          format={isSlack ? "slack" : "emoji"}
          presets={isSlack ? undefined : ["👀", "🤔", "👍"]}
          onSave={(value) => save("reply", { ackReaction: value })}
        />
      )}
      {(kind === "discord" || kind === "msteams") && (
        <>
          <ChannelSettingRow
            label={kind === "discord" ? cfg.discordServerMessages : cfg.teamsChannelMessages}
            hint={kind === "discord" ? cfg.discordServerMessagesHint : cfg.teamsChannelMessagesHint}
          />
          <ChannelSettingRow label={cfg.directMessages} hint={cfg.directMessagesHint} />
        </>
      )}
      {kind === "wechat" && (
        <>
          <ChannelSettingRow label={cfg.wechatContact} hint={t.studioPage.channels.wechat.limitContact} />
          <ChannelSettingRow label={cfg.wechatMessageScope} hint={t.studioPage.channels.wechat.limitNoHistory} />
        </>
      )}
      {operationStatus("reply")}
      <ChannelMessagePreview
        kind={kind}
        layout={
          kind === "discord" ? "server"
            : kind === "wechat" ? "direct"
            : replyInThread || kind === "msteams" ? "thread"
            : previewLocation?.topicId != null ? "topic" : "group"
        }
        mentioned={kind !== "wechat" && (fixed || previewMention)}
        reaction={canConfigureReaction ? current.ackReaction : undefined}
        reactionFormat={isSlack ? "slack" : "emoji"}
        replies={chatEnabled}
        assistantName={assistantName}
      />
      {kind === "wechat" && (
        <details className={DETAIL_DISCLOSURE}>
          <summary className={DETAIL_SUMMARY}>
            {t.studioPage.channels.wechat.limitsTitle}
            <ChevronDown aria-hidden="true" className="ms-auto size-4 shrink-0 group-open:rotate-180" />
          </summary>
          <p className="pb-3 text-sm text-muted-foreground">{t.studioPage.channels.wechat.limitSingleConnection}</p>
        </details>
      )}
    </div>
  );
  return (
    <>
      {replyPanel}
      {accessSlot === undefined ? accessPanel : accessSlot && createPortal(accessPanel, accessSlot)}
    </>
  );
}

export function WhatsAppCloudChatSection({
  phoneNumber,
}: {
  phoneNumber: string | null;
}) {
  const t = useT();
  const add = t.studioPage.channels.add;
  const normalized = phoneNumber
    ? normalizeWhatsAppPhoneNumberInput(phoneNumber)
    : null;
  if (!normalized) return null;

  const chatUrl = `https://wa.me/${normalized}`;
  return (
    <section className="space-y-2">
      <ChannelSettingRow label={add.whatsappCloudChatTitle} help={add.whatsappCloudChatHint}>
        <a
          href={chatUrl}
          target="_blank"
          rel="noreferrer"
          className="inline-flex min-h-11 items-center gap-2 rounded-md border border-border px-3 text-sm font-medium hover:bg-muted md:min-h-9"
        >
          {add.whatsappCloudOpenChat}
          <ExternalLink className="size-3" aria-hidden />
        </a>
      </ChannelSettingRow>
      <details>
        <summary className="min-h-11 w-fit cursor-pointer py-3 text-sm font-medium md:min-h-8 md:py-2">
          {t.studioPage.channels.whatsappCloudGroups.qrDetails}
        </summary>
        <div className="flex flex-col items-start gap-2 pb-3">
          <span className="text-sm">+{normalized}</span>
          <a
            href={chatUrl}
            target="_blank"
            rel="noreferrer"
            aria-label={add.whatsappCloudOpenChat}
            className="rounded-xl border border-border bg-white p-3"
          >
            <QRCodeSVG value={chatUrl} size={160} />
          </a>
        </div>
      </details>
    </section>
  );
}

/** Telegram mention exceptions use the webhook's group and topic inventory. */
function TelegramMentionOverrides({
  config,
  saving,
  onChange,
}: {
  config: ChannelIntegrationConfig;
  saving: boolean;
  onChange: (next: RequireMentionOverride[], location: RequireMentionOverride) => void;
}) {
  const cfg = useT().studioPage.channels.config;
  const overrides = config.requireMentionOverrides ?? [];
  const seenGroups = (config.seenChats ?? [])
    .filter((chat) => chat.chatType !== "p2p")
    .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
  const overrideKey = (chatId: string, topicId: number | null | undefined) =>
    `${chatId}:${topicId ?? "all"}`;
  const overrideSet = new Set(overrides.map((item) => overrideKey(item.chatId, item.topicId)));
  const effectLabel = (config.requireMention ?? true)
    ? cfg.overridesEffectDontRequire
    : cfg.overridesEffectRequire;

  function toggle(chatId: string, topicId: number | null): void {
    const key = overrideKey(chatId, topicId);
    const location = { chatId, topicId };
    onChange(
      overrideSet.has(key)
        ? overrides.filter((item) => overrideKey(item.chatId, item.topicId) !== key)
        : [...overrides, location],
      location,
    );
  }

  return (
    <div className="space-y-2 py-3">
      <div>
        <h3 className="text-sm font-medium">{cfg.overridesLabel}</h3>
        <p className="mt-1 text-sm text-muted-foreground">
          {cfg.overridesDescPrefix} {effectLabel}.
        </p>
      </div>
      {seenGroups.length === 0 ? (
        <p className="text-sm text-muted-foreground">{cfg.overridesNoGroups}</p>
      ) : (
        <ul className="space-y-2">
          {seenGroups.map((chat) => {
            const wholeChat = overrideSet.has(overrideKey(chat.chatId, null));
            const topics = [...chat.topics].sort((a, b) => a.topicId - b.topicId);
            return (
              <li key={chat.chatId} className="rounded-lg border border-border p-3">
                <ConfigToggle
                  label={chat.chatTitle ?? format(cfg.overridesChatFallback, { id: chat.chatId })}
                  checked={wholeChat}
                  disabled={saving}
                  onChange={() => toggle(chat.chatId, null)}
                />
                {chat.isForum && topics.length > 0 && (
                  <ul className="space-y-1 border-s border-border ps-3">
                    {topics.map((topic) => (
                      <li key={topic.topicId}>
                        <ConfigToggle
                          label={topic.name ?? format(cfg.overridesTopicFallback, { id: topic.topicId })}
                          hint={wholeChat ? cfg.overridesInherits : topic.name === null ? cfg.overridesTopicNoNameNote : undefined}
                          checked={wholeChat || overrideSet.has(overrideKey(chat.chatId, topic.topicId))}
                          disabled={wholeChat || saving}
                          onChange={() => toggle(chat.chatId, topic.topicId)}
                        />
                      </li>
                    ))}
                  </ul>
                )}
                <details className="text-xs text-muted-foreground">
                  <summary className="flex min-h-11 cursor-pointer items-center gap-1 md:min-h-7 [&::-webkit-details-marker]:hidden">
                    <ChevronRight aria-hidden="true" className="size-3.5 in-open:rotate-90" />
                    {cfg.overridesDetails}
                  </summary>
                  <code className="wrap-anywhere">{chat.chatId}</code>
                </details>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/**
 * "+ Add channel" modal on studio/channels. A base-ui `Dialog` that hosts
 * `AddChannelForm` — the popup owns the title / close affordance and the
 * scroll container so the form body stays chrome-free (and mountable
 * standalone in tests). Closing mid-pairing is allowed: every connect tab
 * tears its own stream / poll down on unmount.
 */
export function AddChannelDialog({
  open,
  onClose,
  ...formProps
}: {
  open: boolean;
  onClose: () => void;
} & Omit<Parameters<typeof AddChannelForm>[0], "onClose">) {
  const t = useT();
  const add = t.studioPage.channels.add;
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop
          className={cn(
            "fixed inset-0 z-50 bg-foreground/40 backdrop-blur-sm transition-opacity duration-150",
            "data-[starting-style]:opacity-0 data-[ending-style]:opacity-0",
          )}
        />
        <Dialog.Popup
          className={cn(
            "fixed left-1/2 top-1/2 z-50 -translate-x-1/2 -translate-y-1/2",
            // Full-screen sheet on a phone (M5, the settings-modal recipe);
            // a centred card from `sm` up. `dvh`, never `vh`, so Safari's
            // toolbar cannot hide the footer (M6).
            "flex h-[100dvh] w-full max-w-none flex-col sm:h-auto sm:max-h-[calc(100dvh-3rem)] sm:w-[calc(100vw-2rem)] sm:max-w-2xl",
            "rounded-none border border-border bg-background shadow-xl ring-1 ring-foreground/5 outline-none sm:rounded-2xl",
            "transition-all duration-150",
            "data-[starting-style]:opacity-0 data-[starting-style]:scale-95",
            "data-[ending-style]:opacity-0 data-[ending-style]:scale-95",
          )}
        >
          <div className="flex shrink-0 items-center justify-between gap-2 px-5 pt-5 pb-3">
            <Dialog.Title className="text-sm font-semibold text-foreground">
              {add.title}
            </Dialog.Title>
            <Dialog.Close
              aria-label={add.close}
              className="inline-flex size-11 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground md:size-7"
            >
              <X className="size-4" aria-hidden />
            </Dialog.Close>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-5 pb-5">
            {open && <AddChannelForm {...formProps} onClose={onClose} />}
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/**
 * Workspace-driven channel connect — the body of the "+ Add channel" modal
 * (`AddChannelDialog`) on studio/channels. Validates credentials via the
 * workspace-scoped connect endpoints
 * (`POST /api/workspaces/:id/channels/{slack,telegram}`), optionally seeds
 * default routing to an assistant in this workspace, and shows the Slack
 * webhook URL the user must register manually (Telegram auto-registers).
 * Renders no card chrome or title of its own — the dialog owns those.
 */
export function AddChannelForm({
  workspaceId,
  assistants,
  onCreated,
  onClose,
  emailConfigured = false,
  emailDomains = [],
  onEmailCreated,
  initialPlatform = "slack",
  lockPlatform = false,
  canPrepareForStaff = false,
}: {
  workspaceId: string;
  assistants: StudioAssistantSummary[];
  onCreated: (channel: Channel) => void | Promise<void>;
  onClose: () => void;
  /** Owner/admin: may prepare a WeChat connection for a staff member. */
  canPrepareForStaff?: boolean;
  emailConfigured?: boolean;
  emailDomains?: EmailDomainSummary[];
  onEmailCreated?: () => void | Promise<void>;
  /** The platform tab the form opens on. */
  initialPlatform?: ChannelPlatform;
  /** Hide the platform tab strip (the rail's inline Available panel). */
  lockPlatform?: boolean;
}) {
  const t = useT();
  const add = t.studioPage.channels.add;
  const [platform, setPlatform] = useState<ChannelPlatform>(initialPlatform);
  const activeWorkspaceName = useWorkspaces().active?.name ?? "";

  // WhatsApp pairs via QR (no token submit). After the connect stream reports
  // `connected`, the integration row lands shortly after — poll the channel
  // list until the WhatsApp channel appears, then surface it like the others.
  const handleWhatsappConnected = useCallback(async () => {
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        const chans = await listChannels(workspaceId);
        const wa = chans.find(
          (c) => c.channelType === "whatsapp" && c.integrationProvider !== "cloud_api",
        );
        if (wa) {
          await onCreated(wa);
          return;
        }
      } catch {
        // transient — keep polling
      }
      await new Promise((r) => setTimeout(r, 700));
    }
  }, [workspaceId, onCreated]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<
    | null
    | { kind: "slack"; webhookUrl: string }
    | {
        kind: "telegram";
        botUsername: string;
        pairingCode: string | null;
      }
    | { kind: "discord"; botUsername: string; inviteUrl: string; connectorError: string | null }
    | {
        kind: "feishu";
        botName: string;
        brand: "feishu" | "lark";
        connectorError: string | null;
      }
    | { kind: "email"; address: string }
    | { kind: "msteams"; webhookUrl: string }
    | { kind: "custom"; channelId: string; kindLabel: string | null; bridgeToken: string }
  >(null);
  const [copied, setCopied] = useState(false);
  const [inviteCopied, setInviteCopied] = useState(false);
  const [requestedDefault, setDefaultAssistantId] = useState("");
  const defaultAssistantId = assistants.some((a) => a.id === requestedDefault) ? requestedDefault : "";
  const [slackBotToken, setSlackBotToken] = useState("");
  const [signingSecret, setSigningSecret] = useState("");
  const [tgBotToken, setTgBotToken] = useState("");
  const [dcBotToken, setDcBotToken] = useState("");
  const [feishuBrand, setFeishuBrand] = useState<"feishu" | "lark">("feishu");
  const [feishuAppId, setFeishuAppId] = useState("");
  const [feishuAppSecret, setFeishuAppSecret] = useState("");
  const [feishuPermissionsCopied, setFeishuPermissionsCopied] = useState(false);
  const [msAppId, setMsAppId] = useState("");
  const [msAppPassword, setMsAppPassword] = useState("");
  const [msTenantId, setMsTenantId] = useState("");
  const [emailUsername, setEmailUsername] = useState("");
  const [emailDomainId, setEmailDomainId] = useState<string>("__default__");
  const [customName, setCustomName] = useState("");
  const [customKind, setCustomKind] = useState("");
  const verifiedDomains = useMemo(
    () => emailDomains.filter((d) => d.status === "verified"),
    [emailDomains],
  );

  // Slack app manifest customization (collapsed by default).
  const [manifestOpen, setManifestOpen] = useState(false);
  const [appName, setAppName] = useState("My AI Assistant");
  const [appDescription, setAppDescription] = useState(
    "AI assistant powered by Use Brian",
  );
  const [bgColor, setBgColor] = useState("#1e293b");
  const [manifestCopied, setManifestCopied] = useState(false);
  const manifest = useMemo(
    () =>
      buildManifest(PLACEHOLDER_SLACK_WEBHOOK_URL, {
        appName,
        appDescription,
        bgColor,
      }),
    [appName, appDescription, bgColor],
  );

  // Base UI's <SelectValue> renders the raw value (the "__none__" sentinel or an
  // assistant UUID) unless the Root gets an items map; this id→name map (plus
  // the None label) makes the trigger show readable text.
  const defaultAssistantItems = useMemo(
    () => ({
      __none__: add.defaultAssistantNone,
      ...Object.fromEntries(assistants.map((a) => [a.id, a.name])),
    }),
    [assistants, add.defaultAssistantNone],
  );
  const requiredAssistantItems = useMemo(
    () => Object.fromEntries(assistants.map((a) => [a.id, a.name])),
    [assistants],
  );

  function copyManifest(): void {
    void navigator.clipboard.writeText(manifest).then(() => {
      setManifestCopied(true);
      setTimeout(() => setManifestCopied(false), 2000);
    });
  }

  function copyFeishuPermissions(): void {
    void navigator.clipboard.writeText(FEISHU_PERMISSION_IMPORT).then(() => {
      setFeishuPermissionsCopied(true);
      setTimeout(() => setFeishuPermissionsCopied(false), 2000);
    });
  }

  async function submit(): Promise<void> {
    setSubmitting(true);
    setError(null);
    setSuccess(null);
    try {
      if (platform === "slack") {
        const result = await connectSlackChannel(workspaceId, {
          botToken: slackBotToken,
          signingSecret,
          defaultAssistantId: defaultAssistantId || null,
        });
        await onCreated(result.channel);
        setSuccess({
          kind: "slack",
          // Prefer the full URL; fall back to the path when the server
          // doesn't know its own host (dev / misconfigured prod).
          webhookUrl: result.webhookUrl ?? result.webhookPath,
        });
        setSlackBotToken("");
        setSigningSecret("");
      } else if (platform === "telegram") {
        const result = await connectTelegramChannel(workspaceId, {
          botToken: tgBotToken,
          defaultAssistantId: defaultAssistantId || null,
        });
        await onCreated(result.channel);
        setSuccess({
          kind: "telegram",
          botUsername: result.botUsername,
          pairingCode: result.pairingCode,
        });
        setTgBotToken("");
      } else if (platform === "feishu") {
        const result = await connectFeishuChannel(workspaceId, {
          appId: feishuAppId.trim(),
          appSecret: feishuAppSecret,
          brand: feishuBrand,
          defaultAssistantId: defaultAssistantId || null,
        });
        await onCreated(result.channel);
        setSuccess({
          kind: "feishu",
          botName: result.botName,
          brand: result.brand,
          connectorError: result.connectorError,
        });
        setFeishuAppSecret("");
      } else if (platform === "msteams") {
        const result = await connectMsTeamsChannel(workspaceId, {
          appId: msAppId.trim(),
          appPassword: msAppPassword,
          tenantId: msTenantId.trim(),
          defaultAssistantId: defaultAssistantId || null,
        });
        await onCreated(result.channel);
        setSuccess({
          kind: "msteams",
          webhookUrl: result.webhookUrl ?? result.webhookPath,
        });
        setMsAppId("");
        setMsAppPassword("");
        setMsTenantId("");
      } else if (platform === "custom") {
        const kind = customKind.trim();
        const result = await connectCustomChannel(workspaceId, {
          displayName: customName.trim(),
          kind: kind || null,
          defaultAssistantId: defaultAssistantId || null,
        });
        await onCreated(result.channel);
        setSuccess({
          kind: "custom",
          channelId: result.channel.id,
          kindLabel: kind || null,
          bridgeToken: result.bridgeToken,
        });
        setCustomName("");
        setCustomKind("");
      } else if (platform === "email") {
        const result = await createEmailInbox({
          workspaceId,
          username: emailUsername.trim(),
          domainId: emailDomainId === "__default__" ? null : emailDomainId,
          assistantId: defaultAssistantId,
        });
        // The channel row lands with the POST — pull the list once so the
        // rail + detail panel pick up the fresh inbox like other channels.
        const chans = await listChannels(workspaceId);
        const created = chans.find((c) => c.id === result.channelId);
        if (created) await onCreated(created);
        await onEmailCreated?.();
        setSuccess({ kind: "email", address: result.address });
        setEmailUsername("");
      } else {
        const result = await connectDiscordChannel(workspaceId, {
          botToken: dcBotToken,
          defaultAssistantId: defaultAssistantId || null,
        });
        await onCreated(result.channel);
        setSuccess({
          kind: "discord",
          botUsername: result.botUsername,
          inviteUrl: discordInviteUrl(result.botId),
          connectorError: result.connectorError,
        });
        setDcBotToken("");
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSubmitting(false);
    }
  }

  const canSubmit =
    !submitting &&
    !success &&
    (platform === "slack"
      ? slackBotToken.startsWith("xoxb-") && signingSecret.length >= 16
      : platform === "telegram"
        ? tgBotToken.length > 0 &&
          (isHostedEdition() || defaultAssistantId.length > 0)
        : platform === "feishu"
          ? feishuAppId.trim().length > 0 && feishuAppSecret.length > 0
        : platform === "msteams"
          ? msAppId.trim().length > 0 && msAppPassword.length > 0 && msTenantId.trim().length > 0
          : platform === "email"
            ? /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/.test(emailUsername.trim().toLowerCase()) &&
              defaultAssistantId.length > 0
            : platform === "custom"
              ? customName.trim().length > 0
              : dcBotToken.length > 0);

  function pickPlatform(p: ChannelPlatform): void {
    setPlatform(p);
    setSuccess(null);
    setError(null);
  }

  function copyInvite(): void {
    if (success?.kind !== "discord") return;
    void navigator.clipboard.writeText(success.inviteUrl).then(() => {
      setInviteCopied(true);
      setTimeout(() => setInviteCopied(false), 2000);
    });
  }

  function copyWebhook(): void {
    if (success?.kind !== "slack" && success?.kind !== "msteams") return;
    void navigator.clipboard.writeText(success.webhookUrl).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  }

  // Download the ready-to-upload Teams app package: manifest.json (bot id
  // pre-filled) + the brand color/outline icons, zipped client-side.
  async function downloadTeamsPackage(): Promise<void> {
    setError(null);
    try {
      const [colorPng, outlinePng] = await Promise.all(
        ["/icon-192.png", "/teams/outline.png"].map(async (path) => {
          const res = await fetch(path);
          if (!res.ok) throw new Error(`icon fetch failed: ${path}`);
          return new Uint8Array(await res.arrayBuffer());
        }),
      );
      const zip = buildTeamsAppPackage(msAppId, colorPng, outlinePng);
      const blob = new Blob([zip], { type: "application/zip" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "use-brian-teams.zip";
      a.click();
      URL.revokeObjectURL(url);
    } catch {
      setError(add.packageError);
    }
  }

  // shrink-0 + nowrap: the strip scrolls instead of squeezing labels onto two
  // lines. No -mb-px: inside a scroll container the 1px hang can't overlap the
  // container border anyway - it only creates a spurious 1px vertical overflow.
  const TAB_BASE =
    "inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-1.5 text-sm transition-colors max-md:min-h-11";
  // 16px below `md` (M4): iOS zooms the dialog on a 14px focus and stays
  // zoomed; the constant carries the floor so every field it dresses does.
  const FIELD_INPUT =
    "text-[16px] md:text-sm rounded-md border border-border bg-background px-2 py-1.5 font-mono disabled:opacity-50";

  return (
    <div className="flex flex-col gap-4">
      {/* The platform strip outgrows the modal, so it rides ScrollableNav
          (hidden scrollbar + edge arrows) instead of painting a raw scroll
          bar between the tabs and their border. */}
      {!lockPlatform && (
        <div className="max-md:[&>div>button]:min-w-11">
          <ScrollableNav className="flex gap-1 border-b border-border">
            {connectablePlatforms(emailConfigured).map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => pickPlatform(p)}
                className={
                  TAB_BASE +
                  " " +
                  (platform === p
                    ? "border-primary font-medium text-foreground"
                    : "border-transparent text-muted-foreground hover:text-foreground")
                }
              >
                <span className="grid size-5 place-items-center text-muted-foreground">
                  <ChannelTypeIcon type={p} />
                </span>
                <span>{add.platform[p]}</span>
              </button>
            ))}
          </ScrollableNav>
        </div>
      )}

      {platform === "whatsapp" ? (
        <WhatsappConnectTab
          workspaceId={workspaceId}
          assistants={assistants}
          onConnected={handleWhatsappConnected}
          onCloudConnected={(channel) => void onCreated(channel)}
        />
      ) : platform === "wechat" ? (
        <WechatConnectTab
          workspaceId={workspaceId}
          defaultAssistantId={defaultAssistantId || null}
          canPrepareForStaff={canPrepareForStaff}
          accountLabel={(() => { const u = getUserInfo(); return u?.name || u?.email || ""; })()}
          workspaceName={activeWorkspaceName}
          onConnected={(channelId) => {
            void listChannels(workspaceId).then((chans) => {
              const channel = chans.find((c) => c.id === channelId);
              if (channel) void onCreated(channel);
            });
          }}
        />
      ) : platform === "custom" ? (
        <div className="flex flex-col gap-3">
          <p className="text-xs text-muted-foreground">{add.custom.hint}</p>
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium">{add.custom.nameLabel}</span>
            <input
              type="text"
              value={customName}
              onChange={(e) => setCustomName(e.target.value)}
              placeholder={add.custom.namePlaceholder}
              maxLength={200}
              disabled={submitting || !!success}
              className="text-[16px] md:text-sm rounded-md border border-border bg-background px-2 py-1.5 disabled:opacity-50"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium">{add.custom.kindLabel}</span>
            <input
              type="text"
              value={customKind}
              onChange={(e) => setCustomKind(e.target.value)}
              placeholder={add.custom.kindPlaceholder}
              maxLength={64}
              disabled={submitting || !!success}
              className={FIELD_INPUT}
            />
            <span className="text-xs text-muted-foreground">{add.custom.kindHint}</span>
          </label>
        </div>
      ) : platform === "slack" ? (
        <div className="flex flex-col gap-3">
          <p className="text-xs text-muted-foreground">{add.slackHint}</p>

          <button
            type="button"
            onClick={() => setManifestOpen((v) => !v)}
            className="text-xs text-primary hover:underline self-start max-md:inline-flex max-md:items-center max-md:min-h-11 max-md:min-w-11"
          >
            {manifestOpen ? add.manifest.hide : add.manifest.show}
          </button>

          {manifestOpen && (
            <div className="border border-border rounded-md bg-muted/30 p-3 flex flex-col gap-2">
              <div className="flex flex-wrap items-end gap-2">
                <label className="flex flex-col gap-0.5 flex-1 min-w-[200px]">
                  <span className="text-xs font-medium">{add.manifest.appNameLabel}</span>
                  <input
                    type="text"
                    value={appName}
                    onChange={(e) => setAppName(e.target.value)}
                    maxLength={35}
                    disabled={submitting || !!success}
                    className="text-[16px] md:text-sm rounded-md border border-border bg-background px-2 py-1 max-md:min-h-11"
                  />
                </label>
                <label className="flex flex-col gap-0.5">
                  <span className="text-xs font-medium">{add.manifest.colorLabel}</span>
                  <input
                    type="color"
                    value={bgColor}
                    onChange={(e) => setBgColor(e.target.value)}
                    disabled={submitting || !!success}
                    className="h-8 w-12 rounded border border-border cursor-pointer max-md:min-h-11"
                  />
                </label>
              </div>
              <label className="flex flex-col gap-0.5">
                <span className="text-xs font-medium">{add.manifest.descriptionLabel}</span>
                <input
                  type="text"
                  value={appDescription}
                  onChange={(e) => setAppDescription(e.target.value)}
                  maxLength={140}
                  disabled={submitting || !!success}
                  className="text-[16px] md:text-sm rounded-md border border-border bg-background px-2 py-1 max-md:min-h-11"
                />
              </label>
              <p className="text-xs text-muted-foreground">{add.manifest.urlNote}</p>
              <div className="relative">
                <pre className="text-xs font-mono px-3 py-2 rounded bg-background overflow-x-auto max-h-56 overflow-y-auto max-md:pt-14">
                  {manifest}
                </pre>
                <button
                  type="button"
                  onClick={copyManifest}
                  className="absolute top-1.5 right-1.5 text-xs rounded-md border border-border bg-background px-2 py-1 hover:bg-muted max-md:min-h-11 max-md:min-w-11"
                >
                  {manifestCopied ? add.copied : add.manifest.copyManifest}
                </button>
              </div>
              <p className="text-xs text-muted-foreground">{add.manifest.afterCreate}</p>
            </div>
          )}

          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium">{add.botTokenLabel}</span>
            <input
              type="password"
              value={slackBotToken}
              onChange={(e) => setSlackBotToken(e.target.value)}
              placeholder="xoxb-..."
              disabled={submitting || !!success}
              className={cn(FIELD_INPUT, "max-md:min-h-11")}
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium">{add.signingSecretLabel}</span>
            <input
              type="password"
              value={signingSecret}
              onChange={(e) => setSigningSecret(e.target.value)}
              placeholder="••••••••••••••••"
              disabled={submitting || !!success}
              className={cn(FIELD_INPUT, "max-md:min-h-11")}
            />
          </label>
        </div>
      ) : platform === "email" ? (
        <div className="flex flex-col gap-3">
          <p className="text-xs text-muted-foreground">{add.emailHint}</p>
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-1">
              <span className="text-xs font-medium">{add.emailUsernameLabel}</span>
              <input
                type="text"
                value={emailUsername}
                onChange={(e) => setEmailUsername(e.target.value)}
                placeholder="ada"
                disabled={submitting || !!success}
                className={FIELD_INPUT}
              />
            </label>
            <span className="pb-1.5 text-sm text-muted-foreground">@</span>
            <label className="flex flex-col gap-1">
              <span className="text-xs font-medium">{add.emailDomainLabel}</span>
              <Select
                value={emailDomainId}
                onValueChange={(v) => {
                  if (v) setEmailDomainId(v);
                }}
                items={{
                  __default__: "agentmail.to",
                  ...Object.fromEntries(verifiedDomains.map((d) => [d.id, d.domain])),
                }}
                disabled={submitting || !!success}
              >
                <SelectTrigger size="sm" className="text-[16px] md:text-sm">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__default__">agentmail.to</SelectItem>
                  {verifiedDomains.map((d) => (
                    <SelectItem key={d.id} value={d.id}>
                      {d.domain}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
          </div>
        </div>
      ) : platform === "telegram" ? (
        <div className="flex flex-col gap-4">
          <div className="flex items-center gap-3">
            <span className="grid size-10 place-items-center">
              <span className="scale-150">
                <ConnectorIcon connectorId="telegram" />
              </span>
            </span>
            <div>
              <h3 className="text-sm font-semibold">{add.telegramSetupTitle}</h3>
              <p className="text-xs text-muted-foreground">
                {add.telegramSetupSubtitle}
              </p>
            </div>
          </div>

          <ol className="grid gap-2 sm:grid-cols-3">
            <li className="flex items-center gap-2 rounded-lg border border-border bg-background p-2.5">
              <span className="grid size-8 shrink-0 place-items-center rounded-full bg-sky-500/10 text-sky-600 dark:text-sky-400">
                <Bot className="size-4" aria-hidden />
              </span>
              <div className="min-w-0">
                <span className="block text-[11px] font-medium text-muted-foreground">
                  {format(add.telegramStep, { number: 1 })}
                </span>
                <a
                  href="https://t.me/BotFather"
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-xs font-semibold text-primary hover:underline"
                >
                  {add.telegramStepCreate}
                  <ExternalLink className="size-3" aria-hidden />
                </a>
              </div>
            </li>
            <li className="flex items-center gap-2 rounded-lg border border-border bg-background p-2.5">
              <span className="grid size-8 shrink-0 place-items-center rounded-full bg-violet-500/10 text-violet-600 dark:text-violet-400">
                <KeyRound className="size-4" aria-hidden />
              </span>
              <div>
                <span className="block text-[11px] font-medium text-muted-foreground">
                  {format(add.telegramStep, { number: 2 })}
                </span>
                <span className="text-xs font-semibold">
                  {add.telegramStepToken}
                </span>
              </div>
            </li>
            <li className="flex items-center gap-2 rounded-lg border border-border bg-background p-2.5">
              <span className="grid size-8 shrink-0 place-items-center rounded-full bg-emerald-500/10 text-emerald-600 dark:text-emerald-400">
                <CheckCircle2 className="size-4" aria-hidden />
              </span>
              <div>
                <span className="block text-[11px] font-medium text-muted-foreground">
                  {format(add.telegramStep, { number: 3 })}
                </span>
                <span className="text-xs font-semibold">
                  {add.telegramStepAssistant}
                </span>
              </div>
            </li>
          </ol>

          <label className="flex flex-col gap-1">
            <span className="inline-flex items-center gap-1.5 text-xs font-medium">
              <KeyRound className="size-3.5 text-muted-foreground" aria-hidden />
              {add.botTokenLabel}
            </span>
            <input
              type="password"
              value={tgBotToken}
              onChange={(e) => setTgBotToken(e.target.value)}
              placeholder="123456:ABC-..."
              disabled={submitting || !!success}
              className={FIELD_INPUT}
            />
          </label>

          <label className="flex flex-col gap-1">
            <span className="inline-flex items-center gap-1.5 text-xs font-medium">
              <Bot className="size-3.5 text-muted-foreground" aria-hidden />
              {add.defaultAssistantLabel}
            </span>
            <Select
              value={defaultAssistantId || "__none__"}
              onValueChange={(v) =>
                setDefaultAssistantId(v && v !== "__none__" ? v : "")
              }
              items={defaultAssistantItems}
              disabled={submitting || !!success}
            >
              <SelectTrigger size="sm" className="text-[16px] md:text-sm">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__none__">{add.defaultAssistantNone}</SelectItem>
                {assistants.map((a) => (
                  <SelectItem key={a.id} value={a.id}>
                    {a.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
        </div>
      ) : platform === "feishu" ? (
        <div className="flex flex-col gap-3">
          <p className="text-xs text-muted-foreground">{add.feishu.hint}</p>
          <a
            href={
              feishuBrand === "feishu"
                ? "https://open.feishu.cn/app"
                : "https://open.larksuite.com/app"
            }
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 self-start text-xs text-primary hover:underline"
          >
            {add.feishu.portalLink}
            <ExternalLink className="size-3" aria-hidden />
          </a>
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium">{add.feishu.brandLabel}</span>
            <Select
              value={feishuBrand}
              onValueChange={(v) => {
                if (v === "feishu" || v === "lark") setFeishuBrand(v);
              }}
              items={{
                feishu: add.feishu.brandFeishu,
                lark: add.feishu.brandLark,
              }}
              disabled={submitting || !!success}
            >
              <SelectTrigger size="sm" className="text-[16px] md:text-sm">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="feishu">{add.feishu.brandFeishu}</SelectItem>
                <SelectItem value="lark">{add.feishu.brandLark}</SelectItem>
              </SelectContent>
            </Select>
          </label>
          <details
            open
            className="rounded-lg border border-border bg-muted/30"
          >
            <summary className="cursor-pointer px-3 py-2.5 text-sm font-semibold marker:text-muted-foreground">
              {add.feishu.guideTitle}
            </summary>
            <div className="flex flex-col gap-3 border-t border-border px-3 py-3">
              <p className="text-xs text-muted-foreground">
                {add.feishu.guideIntro}
              </p>
              <ol className="list-decimal space-y-3 pl-4 text-xs">
                <li className="pl-1">{add.feishu.guideBot}</li>
                <li className="space-y-2 pl-1">
                  <p>{add.feishu.guidePermissions}</p>
                  <pre className="max-h-52 overflow-auto whitespace-pre-wrap break-all rounded-md bg-background p-2 font-mono text-[11px] leading-4">
                    {FEISHU_PERMISSION_IMPORT}
                  </pre>
                  <button
                    type="button"
                    onClick={copyFeishuPermissions}
                    className="rounded-md border border-border bg-background px-2 py-1 text-xs font-medium hover:bg-muted"
                  >
                    {feishuPermissionsCopied
                      ? add.feishu.permissionsCopied
                      : add.feishu.copyPermissions}
                  </button>
                </li>
                <li className="space-y-1.5 pl-1">
                  <p>{add.feishu.guideEvents}</p>
                  <div className="flex flex-col items-start gap-1">
                    {FEISHU_CHANNEL_EVENTS.map((event) => (
                      <code
                        key={event}
                        className="rounded bg-background px-1.5 py-0.5 font-mono text-[11px]"
                      >
                        {event}
                      </code>
                    ))}
                  </div>
                </li>
                <li className="space-y-1.5 pl-1">
                  <p>{add.feishu.guideCallback}</p>
                  <code className="inline-block rounded bg-background px-1.5 py-0.5 font-mono text-[11px]">
                    {FEISHU_CARD_CALLBACK}
                  </code>
                </li>
                <li className="pl-1">{add.feishu.guidePublish}</li>
              </ol>
              <p className="rounded-md bg-amber-500/10 px-2.5 py-2 text-xs text-amber-800 dark:text-amber-200">
                {add.feishu.guideScopeNote}
              </p>
            </div>
          </details>
          <p className="text-xs text-muted-foreground">
            {add.feishu.credentialsHint}
          </p>
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium">{add.feishu.appIdLabel}</span>
            <input
              type="text"
              value={feishuAppId}
              onChange={(e) => setFeishuAppId(e.target.value)}
              placeholder="cli_..."
              disabled={submitting || !!success}
              className={FIELD_INPUT}
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium">{add.feishu.appSecretLabel}</span>
            <input
              type="password"
              value={feishuAppSecret}
              onChange={(e) => setFeishuAppSecret(e.target.value)}
              placeholder="••••••••••••••••"
              disabled={submitting || !!success}
              className={FIELD_INPUT}
            />
          </label>
        </div>
      ) : platform === "msteams" ? (
        <div className="flex flex-col gap-3">
          <p className="text-xs text-muted-foreground">{add.msteamsHint}</p>
          <a
            href="https://portal.azure.com/#create/Microsoft.AzureBot"
            target="_blank"
            rel="noreferrer"
            className="text-xs text-primary hover:underline self-start"
          >
            {add.msteamsPortalLink}
          </a>
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium">{add.appIdLabel}</span>
            <input
              type="text"
              value={msAppId}
              onChange={(e) => setMsAppId(e.target.value)}
              placeholder="00000000-0000-0000-0000-000000000000"
              disabled={submitting || !!success}
              className={FIELD_INPUT}
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium">{add.appPasswordLabel}</span>
            <input
              type="password"
              value={msAppPassword}
              onChange={(e) => setMsAppPassword(e.target.value)}
              placeholder="••••••••••••••••"
              disabled={submitting || !!success}
              className={FIELD_INPUT}
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium">{add.tenantIdLabel}</span>
            <input
              type="text"
              value={msTenantId}
              onChange={(e) => setMsTenantId(e.target.value)}
              placeholder="00000000-0000-0000-0000-000000000000"
              disabled={submitting || !!success}
              className={FIELD_INPUT}
            />
          </label>
          <button
            type="button"
            onClick={() => void downloadTeamsPackage()}
            className="text-xs text-primary hover:underline self-start"
          >
            {add.downloadPackage}
          </button>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          <p className="text-xs text-muted-foreground">{add.discordHint}</p>
          <a
            href="https://discord.com/developers/applications"
            target="_blank"
            rel="noreferrer"
            className="text-xs text-primary hover:underline self-start"
          >
            {add.discordPortalLink}
          </a>
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium">{add.botTokenLabel}</span>
            <input
              type="password"
              value={dcBotToken}
              onChange={(e) => setDcBotToken(e.target.value)}
              placeholder="MTIzNDU2..."
              disabled={submitting || !!success}
              className={FIELD_INPUT}
            />
          </label>
        </div>
      )}

      {platform !== "whatsapp" && platform !== "telegram" && (
        <label className="flex flex-col gap-1">
          <span className="text-xs font-medium">
            {platform === "email"
              ? add.emailHandlerLabel
              : add.defaultAssistantLabel}
          </span>
          <Select
            value={
              platform === "email"
                ? defaultAssistantId
                : defaultAssistantId || "__none__"
            }
            onValueChange={(v) =>
              setDefaultAssistantId(v && v !== "__none__" ? v : "")
            }
            items={
              platform === "email"
                ? requiredAssistantItems
                : defaultAssistantItems
            }
            disabled={submitting || !!success}
          >
            <SelectTrigger size="sm" className="text-[16px] md:text-sm max-md:min-h-11">
              <SelectValue
                placeholder={
                  platform === "email"
                    ? add.emailHandlerPlaceholder
                    : undefined
                }
              />
            </SelectTrigger>
            <SelectContent>
              {platform !== "email" && (
                <SelectItem value="__none__">{add.defaultAssistantNone}</SelectItem>
              )}
              {assistants.map((a) => (
                <SelectItem key={a.id} value={a.id}>
                  {a.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <span className="text-xs text-muted-foreground">
            {platform === "email"
              ? add.emailHandlerHint
              : add.defaultAssistantHint}
          </span>
        </label>
      )}

      {platform !== "whatsapp" && platform !== "wechat" && !success && (
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => void submit()}
            disabled={!canSubmit}
            className="text-sm font-medium rounded-md bg-action text-action-foreground px-3 py-1.5 disabled:opacity-50 max-md:min-h-11 max-md:min-w-11"
          >
            {submitting ? add.connecting : add.connect}
          </button>
          {error && <span className="text-xs text-destructive">{error}</span>}
        </div>
      )}

      {success?.kind === "slack" && (
        <div className="rounded-md bg-emerald-500/5 p-3 flex flex-col gap-2">
          <p className="text-sm font-medium text-emerald-600 dark:text-emerald-400">
            {add.connectedSlack}
          </p>
          <p className="text-xs text-muted-foreground">{add.slackWebhookHint}</p>
          <code className="text-xs bg-muted px-2 py-1.5 rounded font-mono break-all">
            {success.webhookUrl}
          </code>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={copyWebhook}
              className="text-xs font-medium rounded-md border border-border px-2 py-1 hover:bg-muted"
            >
              {copied ? add.copied : add.copyWebhook}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="text-xs font-medium rounded-md border border-border px-2 py-1 hover:bg-muted"
            >
              {add.done}
            </button>
          </div>
        </div>
      )}
      {success?.kind === "custom" && (
        <div className="rounded-md bg-emerald-500/5 p-3 flex flex-col gap-3">
          <p className="text-sm font-medium text-emerald-600 dark:text-emerald-400">
            {add.custom.created}
          </p>
          <BridgeTokenReveal
            bridgeToken={success.bridgeToken}
            channelId={success.channelId}
            kind={success.kindLabel}
          />
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="text-xs font-medium rounded-md border border-border px-2 py-1 hover:bg-muted"
            >
              {add.done}
            </button>
          </div>
        </div>
      )}
      {success?.kind === "msteams" && (
        <div className="rounded-md bg-emerald-500/5 p-3 flex flex-col gap-2">
          <p className="text-sm font-medium text-emerald-600 dark:text-emerald-400">
            {add.connectedMsTeams}
          </p>
          <p className="text-xs text-muted-foreground">{add.msteamsWebhookHint}</p>
          <code className="text-xs bg-muted px-2 py-1.5 rounded font-mono break-all">
            {success.webhookUrl}
          </code>
          <p className="text-xs text-muted-foreground">{add.msteamsUploadHint}</p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={copyWebhook}
              className="text-xs font-medium rounded-md border border-border px-2 py-1 hover:bg-muted"
            >
              {copied ? add.copied : add.copyWebhook}
            </button>
            <button
              type="button"
              onClick={() => void downloadTeamsPackage()}
              className="text-xs font-medium rounded-md border border-border px-2 py-1 hover:bg-muted"
            >
              {add.downloadPackage}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="text-xs font-medium rounded-md border border-border px-2 py-1 hover:bg-muted"
            >
              {add.done}
            </button>
          </div>
        </div>
      )}
      {success?.kind === "email" && (
        <div className="rounded-md bg-emerald-500/5 p-3 flex items-center justify-between gap-2">
          <p className="text-sm font-medium text-emerald-600 dark:text-emerald-400 break-all">
            {format(add.connectedEmail, { address: success.address })}
          </p>
          <button
            type="button"
            onClick={onClose}
            className="text-xs font-medium rounded-md border border-border px-2 py-1 hover:bg-muted"
          >
            {add.done}
          </button>
        </div>
      )}
      {success?.kind === "telegram" && (
        <div className="rounded-md bg-emerald-500/5 p-3 flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <ConnectorIcon connectorId="telegram" />
            <CheckCircle2
              className="size-4 text-emerald-600 dark:text-emerald-400"
              aria-hidden
            />
            <p className="text-sm font-medium text-emerald-600 dark:text-emerald-400">
              {format(add.connectedTelegram, { username: success.botUsername })}
            </p>
          </div>
          {success.pairingCode && (
            <>
              <p className="text-xs text-muted-foreground">
                {add.telegramPairingHint}
              </p>
              <code className="w-fit rounded bg-muted px-3 py-1.5 font-mono text-base font-semibold tracking-[0.2em]">
                {success.pairingCode}
              </code>
            </>
          )}
          <div className="flex items-center gap-2">
            {success.pairingCode && (
              <a
                href={`https://t.me/${encodeURIComponent(success.botUsername)}?start=${encodeURIComponent(success.pairingCode)}`}
                target="_blank"
                rel="noreferrer"
                className="text-xs font-medium rounded-md bg-action text-action-foreground px-2 py-1"
              >
                {add.telegramPairingOpen}
              </a>
            )}
            <button
              type="button"
              onClick={onClose}
              className="text-xs font-medium rounded-md border border-border px-2 py-1 hover:bg-muted"
            >
              {add.done}
            </button>
          </div>
        </div>
      )}
      {success?.kind === "feishu" && (
        <div className="flex flex-col gap-2 rounded-md bg-emerald-500/5 p-3">
          <p className="text-sm font-medium text-emerald-600 dark:text-emerald-400">
            {format(add.feishu.connected, {
              name: success.botName,
              platform:
                success.brand === "feishu"
                  ? add.feishu.brandFeishu
                  : add.feishu.brandLark,
            })}
          </p>
          {success.connectorError && (
            <p className="text-xs text-amber-600 dark:text-amber-400">
              {add.feishu.connectorWarning}
            </p>
          )}
          <p className="text-xs text-muted-foreground">
            {add.feishu.testHint}
          </p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-border px-2 py-1 text-xs font-medium hover:bg-muted"
            >
              {add.done}
            </button>
          </div>
        </div>
      )}
      {success?.kind === "discord" && (
        <div className="rounded-md bg-emerald-500/5 p-3 flex flex-col gap-2">
          <p className="text-sm font-medium text-emerald-600 dark:text-emerald-400">
            {format(add.connectedDiscord, { username: success.botUsername })}
          </p>
          {success.connectorError && (
            <p className="text-xs text-amber-600 dark:text-amber-400">
              {add.discordConnectorWarning}
            </p>
          )}
          <p className="text-xs text-muted-foreground">{add.discordInviteHint}</p>
          <code className="text-xs bg-muted px-2 py-1.5 rounded font-mono break-all">
            {success.inviteUrl}
          </code>
          <div className="flex items-center gap-2">
            <a
              href={success.inviteUrl}
              target="_blank"
              rel="noreferrer"
              className="text-xs font-medium rounded-md bg-action text-action-foreground px-2 py-1"
            >
              {add.discordInviteOpen}
            </a>
            <button
              type="button"
              onClick={copyInvite}
              className="text-xs font-medium rounded-md border border-border px-2 py-1 hover:bg-muted"
            >
              {inviteCopied ? add.copied : add.copyInvite}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="text-xs font-medium rounded-md border border-border px-2 py-1 hover:bg-muted"
            >
              {add.done}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** WhatsApp QR pairing phases — inline in the Add-a-channel form. */
type WaConnectPhase =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "qr"; value: string }
  | { kind: "expired" }
  | { kind: "error"; message: string }
  | { kind: "connected"; number: string };

/**
 * WhatsApp connect tab — the 4th "Add a channel" tab. Unlike the token-based
 * Slack/Telegram/Discord tabs, WhatsApp pairs a real number via a live QR
 * stream (POST-returning-SSE), so the QR renders inline here. On `connected`
 * the parent polls the channel list so the new WhatsApp channel surfaces like
 * the others. Reuses the `studioPage.ingestRules.whatsapp.*` copy.
 */
function WhatsappConnectTab({
  workspaceId,
  assistants = [],
  onConnected,
  onCloudConnected,
  initialMode = "cloud",
}: {
  workspaceId: string;
  assistants?: StudioAssistantSummary[];
  onConnected: () => void;
  onCloudConnected?: (channel: Channel) => void;
  initialMode?: "cloud" | "linked";
}) {
  const t = useT();
  const wa = t.studioPage.ingestRules.whatsapp;
  const add = t.studioPage.channels.add;
  const [phase, setPhase] = useState<WaConnectPhase>({ kind: "idle" });
  const [mode, setMode] = useState<"cloud" | "linked">(initialMode);
  const [accessToken, setAccessToken] = useState("");
  const [appSecret, setAppSecret] = useState("");
  const [phoneNumberId, setPhoneNumberId] = useState("");
  const [wabaId, setWabaId] = useState("");
  const [requestedAssistant, setAssistantId] = useState("");
  const assistantId = assistants.some((a) => a.id === requestedAssistant) ? requestedAssistant : "";
  const [cloudSubmitting, setCloudSubmitting] = useState(false);
  const [cloudError, setCloudError] = useState<string | null>(null);
  const [cloudResult, setCloudResult] = useState<{ webhookUrl: string; verifyToken: string } | null>(null);
  const [copiedCloud, setCopiedCloud] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const start = useCallback(() => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setPhase({ kind: "loading" });
    connectWhatsappIngest(
      workspaceId,
      {
        onQr: (value) => setPhase({ kind: "qr", value }),
        onConnected: (number) => {
          controller.abort();
          setPhase({ kind: "connected", number });
          onConnected();
        },
        onTimeout: () => setPhase({ kind: "expired" }),
        onError: (message) => setPhase({ kind: "error", message }),
      },
      controller.signal,
    ).catch((e: unknown) => {
      if (!controller.signal.aborted)
        setPhase({ kind: "error", message: (e as Error).message });
    });
  }, [workspaceId, onConnected]);

  useEffect(() => () => abortRef.current?.abort(), []);

  async function connectCloud(): Promise<void> {
    setCloudSubmitting(true);
    setCloudError(null);
    try {
      const result = await connectWhatsAppCloudChannel(workspaceId, {
        accessToken,
        appSecret,
        phoneNumberId: phoneNumberId.trim(),
        wabaId: wabaId.trim(),
        defaultAssistantId: assistantId || null,
      });
      onCloudConnected?.(result.channel);
      setCloudResult({ webhookUrl: result.webhookUrl ?? result.webhookPath, verifyToken: result.verifyToken });
    } catch (e) {
      setCloudError((e as Error).message);
    } finally {
      setCloudSubmitting(false);
    }
  }

  function copyCloudSetup(): void {
    if (!cloudResult) return;
    void navigator.clipboard.writeText(`${cloudResult.webhookUrl}\n${cloudResult.verifyToken}`).then(() => {
      setCopiedCloud(true);
      setTimeout(() => setCopiedCloud(false), 2000);
    });
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex gap-1 rounded-md bg-muted p-1 self-start">
        <button
          type="button"
          onClick={() => setMode("cloud")}
          className={cn("rounded px-2.5 py-1 text-xs", mode === "cloud" ? "bg-background font-medium shadow-sm" : "text-muted-foreground")}
        >
          {add.whatsappCloudMode}
        </button>
        <button
          type="button"
          onClick={() => setMode("linked")}
          className={cn("rounded px-2.5 py-1 text-xs", mode === "linked" ? "bg-background font-medium shadow-sm" : "text-muted-foreground")}
        >
          {add.whatsappLinkedMode}
        </button>
      </div>

      {mode === "cloud" ? (
        cloudResult ? (
          <div className="flex flex-col gap-2 rounded-md bg-emerald-500/5 p-3">
            <p className="text-sm font-medium text-emerald-600 dark:text-emerald-400">{add.connectedWhatsAppCloud}</p>
            <p className="text-xs text-muted-foreground">{add.whatsappCloudWebhookHint}</p>
            <code className="break-all rounded bg-muted px-2 py-1.5 text-xs">{cloudResult.webhookUrl}</code>
            <p className="text-xs text-muted-foreground">{add.whatsappCloudVerifyHint}</p>
            <code className="break-all rounded bg-muted px-2 py-1.5 text-xs">{cloudResult.verifyToken}</code>
            <button type="button" onClick={copyCloudSetup} className="self-start rounded-md border border-border px-2 py-1 text-xs hover:bg-muted">
              {copiedCloud ? add.copied : add.whatsappCloudCopySetup}
            </button>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            <p className="text-xs text-muted-foreground">{add.whatsappCloudHint}</p>
            <a href="https://developers.facebook.com/apps/" target="_blank" rel="noreferrer" className="self-start text-xs text-primary hover:underline">
              {add.whatsappCloudPortalLink}
            </a>
            {[
              [add.whatsappAccessTokenLabel, accessToken, setAccessToken, "EAAB...", "password"],
              [add.whatsappAppSecretLabel, appSecret, setAppSecret, "••••••••••••••••", "password"],
              [add.whatsappPhoneNumberIdLabel, phoneNumberId, setPhoneNumberId, "123456789012345", "text"],
              [add.whatsappWabaIdLabel, wabaId, setWabaId, "123456789012345", "text"],
            ].map(([label, value, setter, placeholder, type]) => (
              <label key={label as string} className="flex flex-col gap-1">
                <span className="text-xs font-medium">{label as string}</span>
                <input
                  type={type as string}
                  value={value as string}
                  onChange={(e) => (setter as (v: string) => void)(e.target.value)}
                  placeholder={placeholder as string}
                  disabled={cloudSubmitting}
                  className="rounded-md border border-border bg-background px-2 py-1.5 font-mono text-[16px] md:text-sm disabled:opacity-50"
                />
              </label>
            ))}
            <label className="flex flex-col gap-1">
              <span className="text-xs font-medium">{add.defaultAssistantLabel}</span>
              <Select
                value={assistantId || "__none__"}
                onValueChange={(v) => setAssistantId(v && v !== "__none__" ? v : "")}
                items={{ __none__: add.defaultAssistantNone, ...Object.fromEntries(assistants.map((a) => [a.id, a.name])) }}
                disabled={cloudSubmitting}
              >
                <SelectTrigger size="sm"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="__none__">{add.defaultAssistantNone}</SelectItem>
                  {assistants.map((a) => <SelectItem key={a.id} value={a.id}>{a.name}</SelectItem>)}
                </SelectContent>
              </Select>
            </label>
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => void connectCloud()}
                disabled={cloudSubmitting || !accessToken || appSecret.length < 8 || !/^\d+$/.test(phoneNumberId) || !/^\d+$/.test(wabaId)}
                className="self-start rounded-md bg-action px-3 py-1.5 text-sm font-medium text-action-foreground disabled:opacity-50"
              >
                {cloudSubmitting ? add.connecting : add.connect}
              </button>
              {cloudError && <span className="text-xs text-destructive">{cloudError}</span>}
            </div>
          </div>
        )
      ) : (
        <>
      <p className="text-xs text-muted-foreground">{wa.subtitle}</p>

      {phase.kind === "qr" ? (
        <div className="flex flex-col items-center gap-2 self-center py-2">
          <div className="rounded-lg bg-white p-3">
            <QRCodeSVG value={phase.value} size={208} />
          </div>
          <p className="max-w-xs text-center text-xs text-muted-foreground">
            {wa.dialogHint}
          </p>
        </div>
      ) : phase.kind === "loading" ? (
        <p className="py-4 text-center text-sm text-muted-foreground">
          {wa.dialogLoading}
        </p>
      ) : phase.kind === "connected" ? (
        <p className="text-sm font-medium text-emerald-600 dark:text-emerald-400">
          {wa.connectedAs.replace("{number}", phase.number)}
        </p>
      ) : phase.kind === "expired" || phase.kind === "error" ? (
        <div className="flex items-center gap-3">
          <span className="text-xs text-destructive">
            {phase.kind === "expired" ? wa.dialogExpired : wa.dialogError}
          </span>
          <button
            type="button"
            onClick={start}
            className="rounded-md bg-action px-3 py-1.5 text-sm font-medium text-action-foreground"
          >
            {wa.dialogRetry}
          </button>
        </div>
      ) : (
        <button
          type="button"
          onClick={start}
          className="self-start rounded-md bg-action px-3 py-1.5 text-sm font-medium text-action-foreground"
        >
          {wa.connectAction}
        </button>
      )}
        </>
      )}
    </div>
  );
}

/** WeChat QR pairing phases — inline in the Add-a-channel form. */
/** Copy-to-clipboard button with a 2 s "Copied!" flip. */
function CopyValueButton({
  value,
  label,
  copiedLabel,
}: {
  value: string;
  label: string;
  copiedLabel: string;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard.writeText(value).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 2000);
        });
      }}
      className="shrink-0 text-xs font-medium rounded-md border border-border px-2 py-1 hover:bg-muted"
    >
      {copied ? copiedLabel : label}
    </button>
  );
}

/**
 * One-time reveal of a custom channel's bridge token, plus the two other
 * facts a bridge needs to boot (channel id, API base URL) and the per-kind
 * quickstart. Shared by the add-channel success state and the rotate-token
 * flow — the token is returned once by the API and never shown again, so
 * the copy affordance and the "copy it now" line live here, in one place.
 * docs/architecture/channels/custom-channel.md → "Studio UI".
 */
export function BridgeTokenReveal({
  bridgeToken,
  channelId,
  kind,
  title,
}: {
  bridgeToken: string;
  channelId: string;
  kind: string | null;
  title?: string;
}) {
  const t = useT();
  const c = t.studioPage.channels.add.custom;
  const row =
    "flex items-center gap-2 rounded-md border border-border bg-background px-2 py-1.5";
  const code = "min-w-0 flex-1 text-xs font-mono break-all";
  const steps =
    kind === "wechat-desktop"
      ? [
          c.kinds.wechatDesktop.step1,
          c.kinds.wechatDesktop.step2,
          c.kinds.wechatDesktop.step3,
          c.kinds.wechatDesktop.step4,
          c.kinds.wechatDesktop.step5,
        ]
      : null;
  return (
    <div className="flex flex-col gap-3">
      {title && <p className="text-sm font-medium">{title}</p>}
      <div className="flex flex-col gap-1">
        <span className="text-xs font-medium">{c.tokenLabel}</span>
        <div className={row}>
          <input
            type="text"
            readOnly
            value={bridgeToken}
            aria-label={c.tokenLabel}
            onFocus={(e) => e.currentTarget.select()}
            className="min-w-0 flex-1 bg-transparent text-[16px] md:text-xs font-mono outline-none"
          />
          <CopyValueButton value={bridgeToken} label={c.copyToken} copiedLabel={c.copied} />
        </div>
        <span className="text-xs font-medium text-amber-600 dark:text-amber-400">
          {c.tokenOnce}
        </span>
      </div>
      <div className="flex flex-col gap-1">
        <span className="text-xs font-medium">{c.channelIdLabel}</span>
        <div className={row}>
          <code className={code}>{channelId}</code>
          <CopyValueButton value={channelId} label={c.copyChannelId} copiedLabel={c.copied} />
        </div>
      </div>
      <div className="flex flex-col gap-1">
        <span className="text-xs font-medium">{c.apiUrlLabel}</span>
        <div className={row}>
          <code className={code}>{DISPLAY_API_URL}</code>
          <CopyValueButton value={DISPLAY_API_URL} label={c.copyApiUrl} copiedLabel={c.copied} />
        </div>
      </div>
      <div className="flex flex-col gap-1">
        <span className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">
          {steps ? c.kinds.wechatDesktop.title : c.quickstartTitle}
        </span>
        {steps ? (
          <ol className="flex flex-col gap-0.5 text-xs text-muted-foreground list-decimal pl-4">
            {steps.map((step, i) => (
              <li key={i}>{step}</li>
            ))}
          </ol>
        ) : (
          <p className="text-xs text-muted-foreground">
            {format(c.genericQuickstart, { path: customChannelBridgePath(channelId) })}
          </p>
        )}
      </div>
    </div>
  );
}

/** Tone of the bridge status chip (mirrors `pillCls`). */
function customStatusTone(status: CustomChannelState["status"]): "on" | "off" | "attention" {
  if (status === "connected") return "on";
  if (status === "needs_action" || status === "error") return "attention";
  return "off";
}

/**
 * Custom bridge state card — what the bridge last published (`PUT /state`)
 * plus the API's liveness view of it. Polls `GET …/custom/state` every 2 s
 * while the detail panel is mounted. Each polling effect owns its timer and
 * in-flight response so a cleaned-up poll cannot affect the next one. Renders the action surface: a QR
 * (`imageDataUrl` wins, else `url`/`text` rendered as a QR by the client), an
 * input field that answers through `POST …/custom/input`, or a
 * confirm-on-device note. "Bridge offline" shows whenever `online` is false,
 * whatever status the bridge last published — a stale `connected` is not
 * connected. docs/architecture/channels/custom-channel.md → "Studio UI".
 */
export function CustomBridgeSection({
  workspaceId,
  channel,
}: {
  workspaceId: string;
  channel: Channel;
}) {
  const t = useT();
  const c = t.studioPage.channels.custom;
  const channelId = channel.id;
  const [state, setState] = useState<CustomChannelState | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [inputValue, setInputValue] = useState("");
  const [inputSending, setInputSending] = useState(false);
  const [inputError, setInputError] = useState(false);
  const [newToken, setNewToken] = useState<string | null>(null);
  const [rotating, setRotating] = useState(false);
  const [rotateError, setRotateError] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [disconnectError, setDisconnectError] = useState(false);
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    async function tick(): Promise<void> {
      if (stopped) return;
      try {
        const next = await getCustomChannelState(workspaceId, channelId);
        if (stopped) return;
        setState(next);
        setLoadError(false);
      } catch {
        if (stopped) return;
        setLoadError(true);
      }
      if (stopped) return;
      timer = setTimeout(() => void tick(), 2000);
    }
    void tick();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [workspaceId, channelId]);

  // A fresh action request should not inherit a half-typed answer to the
  // previous one.
  const requestId = state?.action?.kind === "input" ? state.action.requestId : null;
  useEffect(() => {
    setInputValue("");
    setInputError(false);
  }, [requestId]);

  async function submitInput(): Promise<void> {
    if (!requestId || !inputValue.trim() || inputSending) return;
    setInputSending(true);
    setInputError(false);
    try {
      await submitCustomChannelInput(workspaceId, channelId, {
        requestId,
        value: inputValue.trim(),
      });
      setInputValue("");
    } catch {
      setInputError(true);
    } finally {
      setInputSending(false);
    }
  }

  async function rotate(): Promise<void> {
    const ok = await confirmDialog({
      title: c.rotateConfirmTitle,
      description: c.rotateConfirmBody,
      confirmLabel: c.rotateConfirmCta,
      cancelLabel: c.cancel,
      variant: "destructive",
    });
    if (!ok) return;
    setRotating(true);
    setRotateError(false);
    try {
      const result = await rotateCustomChannelToken(workspaceId, channelId);
      setNewToken(result.bridgeToken);
    } catch {
      setRotateError(true);
    } finally {
      setRotating(false);
    }
  }

  async function disconnect(): Promise<void> {
    const ok = await confirmDialog({
      title: c.disconnectConfirmTitle,
      description: c.disconnectConfirmBody,
      confirmLabel: c.disconnectConfirmCta,
      cancelLabel: c.cancel,
      variant: "destructive",
    });
    if (!ok) return;
    setDisconnecting(true);
    setDisconnectError(false);
    try {
      await disconnectCustomChannel(workspaceId, channelId);
    } catch {
      setDisconnectError(true);
    } finally {
      setDisconnecting(false);
    }
  }

  const status = state?.status ?? "connecting";
  const online = state?.online ?? false;
  const action = state?.action ?? null;
  const qrValue =
    action?.kind === "qr" && !action.imageDataUrl ? (action.url ?? action.text ?? null) : null;

  return (
    <section className="flex flex-col gap-3">
      <ChannelSettingRow label={c.stateTitle} hint={state?.accountLabel ?? undefined}>
        <div className="flex flex-wrap items-center gap-2">
          <span className={pillCls(customStatusTone(status))}>{c.status[status]}</span>
          <span className={pillCls(online ? "on" : "attention")}>{online ? c.online : c.offline}</span>
        </div>
      </ChannelSettingRow>

      {loadError && <p className="text-sm text-destructive" role="alert">{c.stateError}</p>}

      {state && !state.lastSeenAt && (
        <p className="text-xs text-muted-foreground">{c.neverSeen}</p>
      )}

      {state?.message && <p className="text-sm">{state.message}</p>}

      {action?.kind === "qr" && (
        <div className="flex flex-col items-center gap-2 self-center py-2">
          <div className="rounded-lg bg-white p-3">
            {action.imageDataUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={action.imageDataUrl}
                alt={c.qrHint}
                width={208}
                height={208}
                className="block h-52 w-52"
              />
            ) : qrValue ? (
              <QRCodeSVG value={qrValue} size={208} />
            ) : null}
          </div>
          {!action.imageDataUrl && !action.url && action.text && (
            <code className="text-xs font-mono break-all">{action.text}</code>
          )}
          {!state?.message && (
            <p className="max-w-xs text-center text-xs text-muted-foreground">{c.qrHint}</p>
          )}
          {action.expiresAt && (
            <p className="text-[11px] text-muted-foreground">
              {format(c.qrExpires, { time: new Date(action.expiresAt).toLocaleTimeString() })}
            </p>
          )}
        </div>
      )}

      {action?.kind === "input" && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submitInput();
          }}
          className="flex flex-col gap-2"
        >
          <label className="text-sm">{action.prompt}</label>
          <div className="flex items-center gap-2">
            <input
              type="text"
              inputMode={action.inputKind === "numeric" ? "numeric" : "text"}
              value={inputValue}
              onChange={(e) => setInputValue(e.target.value)}
              placeholder={c.inputPlaceholder}
              aria-label={action.prompt}
              disabled={inputSending}
              className="min-h-11 min-w-0 flex-1 rounded-md border border-input bg-background px-3 text-[16px] md:min-h-9 md:text-sm"
            />
            <button
              type="submit"
              disabled={!inputValue.trim() || inputSending}
              className="min-h-11 rounded-md bg-action px-3 text-sm font-medium text-action-foreground disabled:opacity-50 md:min-h-9"
            >
              {inputSending ? c.inputSending : c.inputSubmit}
            </button>
          </div>
          {inputError && <p className="text-xs text-destructive">{c.inputError}</p>}
        </form>
      )}

      {action?.kind === "confirm_on_device" && (
        <p className="rounded-md border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-sm">
          {action.message}
        </p>
      )}

      {state && state.outboxDepth > 0 && (
        <p className="text-xs text-muted-foreground">
          {format(c.outboxDepth, { n: state.outboxDepth })}
        </p>
      )}

      {newToken && (
        <div className="rounded-md bg-emerald-500/5 p-3 flex flex-col gap-2">
          <BridgeTokenReveal
            bridgeToken={newToken}
            channelId={channelId}
            kind={null}
            title={c.newTokenTitle}
          />
          <button
            type="button"
            onClick={() => setNewToken(null)}
            className="min-h-11 self-start rounded-md border border-border px-3 text-sm font-medium hover:bg-muted md:min-h-9"
          >
            {c.dismiss}
          </button>
        </div>
      )}

      <details>
        <summary className="min-h-11 w-fit cursor-pointer py-3 text-sm font-medium md:min-h-8 md:py-2">{c.manageConnection}</summary>
        {state && (
          <dl className="mb-3 grid gap-2 text-xs text-muted-foreground sm:grid-cols-2">
            {state.bridgeVersion && <div><dt>{c.bridgeVersion}</dt><dd className="break-all font-mono">{state.bridgeVersion}</dd></div>}
            {state.lastSeenAt && <div><dt>{c.lastSeen}</dt><dd><time dateTime={state.lastSeenAt}>{new Date(state.lastSeenAt).toLocaleString()}</time></dd></div>}
          </dl>
        )}
        <div className="flex flex-wrap items-center gap-2 pb-3">
          <button
            type="button"
            onClick={() => void rotate()}
            disabled={rotating}
            className="min-h-11 rounded-md border border-border px-3 text-sm font-medium hover:bg-muted disabled:opacity-50 md:min-h-9"
          >
            {c.rotateToken}
          </button>
          <button
            type="button"
            onClick={() => void disconnect()}
            disabled={disconnecting || status === "disconnected"}
            className="min-h-11 rounded-md border border-border px-3 text-sm font-medium text-destructive hover:bg-muted disabled:opacity-50 md:min-h-9"
          >
            {c.disconnect}
          </button>
          {rotateError && <p className="text-sm text-destructive" role="alert">{c.rotateError}</p>}
          {disconnectError && (
            <p className="text-sm text-destructive" role="alert">{c.disconnectError}</p>
          )}
        </div>
      </details>
    </section>
  );
}

/**
 * WhatsApp replies (bot) config — rendered on the WhatsApp channel card under
 * the group list. Toggles the `chat` capability, sets the send scope (DM-only
 * by default; groups gated), and manages the reply triggers (mention / keyword
 * / DM / always). Backed by the bot endpoints in whatsapp-ingest-admin.ts.
 * Personal-number caveat: replying into groups sends from the user's own
 * number, so groups are opt-in and surfaced with a warning.
 */
/**
 * WhatsApp bot access control — who the bot may answer (Telegram-parity).
 * Everyone / specific numbers (allowlist) / people in my groups. The allowlist
 * numbers are phone digits, re-normalized server-side. Saves through the
 * `/whatsapp/bot/access` endpoint via the parent's `run` wrapper.
 */
function WhatsappAccessControl({
  config,
  busy,
  onSave,
}: {
  config: WhatsappBotConfig;
  busy: boolean;
  onSave: (mode: WhatsappBotAccessMode, numbers: string[]) => void;
}) {
  const t = useT();
  const acc = t.studioPage.ingestRules.whatsapp.bot.access;
  const mode = config.accessMode;
  // The chip list shows whichever number-mode is active.
  const numberMode = mode === "blocklist";
  const numbers = numberMode ? config.blockedNumbers : config.allowedNumbers;
  const showNumbers = mode === "allowlist" || mode === "blocklist";
  const modeHelp = {
    allow_all: acc.everyoneDesc,
    allowlist: acc.numbersDesc,
    blocklist: acc.blockDesc,
    group_members: acc.groupMembersDesc,
  }[mode];

  function addNumber(value: string): void {
    const digits = value.replace(/\D/g, "");
    if (digits.length < 5 || numbers.includes(digits)) return;
    onSave(mode, [...numbers, digits]);
  }

  return (
    <div className="space-y-2">
      <ChannelSettingRow label={acc.label} help={
        <div className="space-y-2">
          <p>{modeHelp}</p>
          {(mode === "allowlist" || mode === "group_members") && <p>{acc.lidNote}</p>}
          {showNumbers && <p>{acc.numberHint}</p>}
        </div>
      }>
        <Select
          items={[
            { value: "allow_all", label: acc.everyone },
            { value: "allowlist", label: acc.numbers },
            { value: "blocklist", label: acc.block },
            { value: "group_members", label: acc.groupMembers },
          ]}
          value={mode}
          disabled={busy}
          onValueChange={(v) => {
            if (v && v !== mode) onSave(v as WhatsappBotAccessMode,
              v === "blocklist" ? config.blockedNumbers : config.allowedNumbers);
          }}
        >
          <SelectTrigger aria-label={acc.label} size="sm" className="min-h-11 w-full text-[16px] sm:w-auto sm:min-w-48 md:min-h-9 md:text-sm">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="allow_all">{acc.everyone}</SelectItem>
            <SelectItem value="allowlist">{acc.numbers}</SelectItem>
            <SelectItem value="blocklist">{acc.block}</SelectItem>
            <SelectItem value="group_members">{acc.groupMembers}</SelectItem>
          </SelectContent>
        </Select>
      </ChannelSettingRow>
      {showNumbers && (
        <div className="flex flex-col gap-1.5">
          {numbers.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {numbers.map((num, i) => (
                <span
                  key={`${num}-${i}`}
                  className="inline-flex items-center gap-1 rounded-md border border-border bg-muted px-2 py-1 font-mono text-xs"
                >
                  {num}
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={acc.removeNumber}
                    onClick={() =>
                      onSave(
                        mode,
                        numbers.filter((_, j) => j !== i),
                      )
                    }
                    className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-destructive disabled:opacity-50 md:min-h-8 md:min-w-8"
                  >
                    <X className="size-4" aria-hidden />
                  </button>
                </span>
              ))}
            </div>
          )}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const input = e.currentTarget.elements.namedItem(
                "waAccessNumber",
              ) as HTMLInputElement;
              addNumber(input.value);
              input.value = "";
            }}
            className="flex flex-wrap items-center gap-2"
          >
            <input
              name="waAccessNumber"
              type="text"
              inputMode="numeric"
              disabled={busy}
              aria-label={acc.numberLabel}
              placeholder={acc.numberPlaceholder}
              className="min-h-11 min-w-0 flex-1 rounded-md border border-input bg-background px-3 text-[16px] md:min-h-9 md:text-sm"
            />
            <button
              type="submit"
              disabled={busy}
              className="min-h-11 rounded-md border border-border px-3 text-sm font-medium hover:bg-muted disabled:opacity-50 md:min-h-9"
            >
              {numberMode ? acc.blockNumber : acc.addNumber}
            </button>
          </form>
        </div>
      )}
    </div>
  );
}

function WhatsappGroupOptIn({
  groups,
  selected,
  busy,
  onSave,
}: {
  groups: WhatsappGroup[] | undefined;
  selected: string[];
  busy: boolean;
  onSave: (groupOptIn: string[]) => void;
}) {
  const wa = useT().studioPage.ingestRules.whatsapp;
  return (
    <section className="space-y-2">
      <h3 className="text-sm font-semibold">{wa.bot.groupOptInTitle}</h3>
      <p className="text-sm text-muted-foreground">{wa.bot.groupOptInHint}</p>
      {groups && groups.length === 0 && (
        <p className="text-sm text-muted-foreground">{wa.bot.groupOptInEmpty}</p>
      )}
      {groups && groups.length > 0 && (
        <ul className="divide-y divide-border rounded-lg border border-border px-3">
          {groups.map((group) => (
            <li key={group.chatJid} className="py-1">
              <ConfigToggle
                label={group.title || wa.untitledGroup}
                checked={selected.includes(group.chatJid)}
                disabled={busy}
                onChange={(checked) => onSave(checked
                  ? [...selected, group.chatJid]
                  : selected.filter((jid) => jid !== group.chatJid))}
              />
              <details className="text-xs text-muted-foreground">
                <summary className="min-h-11 cursor-pointer px-2 py-2 md:min-h-8">{wa.bot.groupDetails}</summary>
                <code className="block break-all px-2 pb-2">{group.chatJid}</code>
              </details>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function WhatsappRepliesSection({
  workspaceId,
  groups,
  accessSlot,
  assistantName,
  onChatChanged,
}: {
  workspaceId: string;
  groups?: WhatsappGroup[];
  accessSlot?: HTMLDivElement | null;
  assistantName?: string;
  onChatChanged?: (enabled: boolean) => void;
}) {
  const t = useT();
  const wa = t.studioPage.ingestRules.whatsapp;
  const bot = wa.bot;
  const [config, setConfig] = useState<WhatsappBotConfig | null>(null);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [replyError, setReplyError] = useState(false);
  const [accessError, setAccessError] = useState(false);
  const [newType, setNewType] = useState("is_dm");
  const [keywords, setKeywords] = useState("");
  const locked = useRef(false);

  const load = useCallback(async () => {
    const next = await getWhatsappBot(workspaceId);
    setConfig(next);
    setLoadError(false);
    return next;
  }, [workspaceId]);

  useEffect(() => {
    void load().catch(() => setLoadError(true));
  }, [load]);

  async function run(
    fn: () => Promise<unknown>,
    setError = setReplyError,
    onSaved?: (config: WhatsappBotConfig) => void,
  ): Promise<boolean> {
    if (locked.current) return false;
    locked.current = true;
    setBusy(true);
    setError(false);
    try {
      await fn();
      const persisted = await load();
      onSaved?.(persisted);
      return true;
    } catch {
      setError(true);
      return false;
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }

  const triggerLabels: Record<string, string> = {
    is_dm: bot.triggerIsDm,
    is_mention: bot.triggerIsMention,
    keyword_match: bot.triggerKeyword,
    always: bot.triggerAlways,
  };
  const chatEnabled = config?.chatEnabled ?? false;
  const groupReplies = config?.sendScope === "dm_and_groups";
  const mentioned = groupReplies && config.triggers.some((trigger) => trigger.filterType === "is_mention");
  const exampleText = t.studioPage.channels.config.preview.whatsapp.prompt.toLowerCase();
  const groupTriggerMatches = config?.triggers.some((trigger) => {
    if (trigger.filterType === "always" || trigger.filterType === "is_mention") return true;
    const words = trigger.filterParams.keywords;
    return trigger.filterType === "keyword_match" && Array.isArray(words)
      && words.some((word) => typeof word === "string" && word.trim() && exampleText.includes(word.toLowerCase()));
  });
  const previewReplies = Boolean(assistantName && config?.connected && chatEnabled
    && (!groupReplies || (config.groupOptIn.length > 0 && groupTriggerMatches)));

  const access = (
    <div className="space-y-2">
      {chatEnabled && config ? (
        <WhatsappAccessControl config={config} busy={busy}
          onSave={(mode, numbers) => void run(() => setWhatsappBotAccess(workspaceId, mode, numbers), setAccessError)} />
      ) : config ? (
        <ChannelSettingRow label={bot.accessReadOnlyTitle} hint={bot.accessReadOnlyHint} />
      ) : null}
      {accessError && <p className="text-sm text-destructive" role="alert">{bot.error}</p>}
    </div>
  );

  return (
    <div className="space-y-3">
      <ConfigToggle
        label={bot.enableLabel}
        hint={chatEnabled ? bot.enableHint : bot.disabledHint}
        checked={chatEnabled}
        disabled={busy || !config?.connected}
        onChange={(enabled) => void run(
          () => enabled ? enableWhatsappBot(workspaceId, "dm") : disableWhatsappBot(workspaceId),
          setReplyError,
          (persisted) => onChatChanged?.(persisted.chatEnabled),
        )}
      />
      {loadError && (
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-sm text-destructive" role="alert">{wa.loadError}</p>
          <button type="button" onClick={() => void load().catch(() => setLoadError(true))}
            className="min-h-11 rounded-md border border-border px-3 text-sm hover:bg-muted md:min-h-9">{bot.retry}</button>
        </div>
      )}

      {chatEnabled && config && (
        <>
          <ConfigToggle
            label={bot.groupRepliesLabel}
            hint={bot.groupWarning}
            checked={groupReplies}
            disabled={busy}
            onChange={(enabled) => void run(() => enableWhatsappBot(
              workspaceId,
              (enabled ? "dm_and_groups" : "dm") satisfies WhatsappBotSendScope,
            ))}
          />
          {groupReplies && (
            <WhatsappGroupOptIn selected={config.groupOptIn} groups={groups} busy={busy}
              onSave={(groupOptIn) => void run(() => setWhatsappBotBehavior(workspaceId, { groupOptIn }))} />
          )}
          <ChannelReactionSetting
            value={config.ackReaction}
            disabled={busy}
            format="emoji"
            hint={bot.ackHint}
            onSave={(emoji) => run(() => setWhatsappBotBehavior(workspaceId, { ackReaction: emoji }))}
          />
          <details>
            <summary className="min-h-11 w-fit cursor-pointer py-3 text-sm font-medium md:min-h-8 md:py-2">{bot.triggersTitle}</summary>
            <div className="space-y-3 pb-3">
              {config.triggers.length === 0 ? (
                <p className="text-sm text-muted-foreground">{bot.groupTriggersEmpty}</p>
              ) : (
                <ul className="divide-y divide-border">
                  {config.triggers.map((trigger) => {
                    const words = trigger.filterParams.keywords;
                    return (
                      <li key={trigger.id} className="flex flex-wrap items-center gap-2 py-1 text-sm">
                        <span className="font-medium">{triggerLabels[trigger.filterType] ?? trigger.filterType}</span>
                        {trigger.filterType === "keyword_match" && Array.isArray(words) && (
                          <span className="min-w-0 break-words text-muted-foreground">{words.join(", ")}</span>
                        )}
                        <button type="button" disabled={busy}
                          onClick={() => void run(() => deleteWhatsappBotTrigger(workspaceId, trigger.id))}
                          className="ml-auto min-h-11 rounded-md px-2 text-muted-foreground hover:bg-muted hover:text-destructive disabled:opacity-50 md:min-h-9">
                          {bot.remove}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}

              <form className="flex flex-wrap items-center gap-2" onSubmit={(event) => {
                event.preventDefault();
                const words = keywords.split(",").map((word) => word.trim()).filter(Boolean);
                if (newType === "keyword_match" && !words.length) return;
                void run(() => addWhatsappBotTrigger(workspaceId, newType,
                  newType === "keyword_match" ? { keywords: words } : {}));
              }}>
                <Select items={triggerLabels} value={newType} disabled={busy} onValueChange={(value) => { if (value) setNewType(value); }}>
                  <SelectTrigger size="sm" aria-label={bot.triggerTypeLabel} className="min-h-11 w-full text-[16px] sm:w-auto sm:min-w-40 md:min-h-9 md:text-sm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {Object.entries(triggerLabels).map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}
                  </SelectContent>
                </Select>
                {newType === "keyword_match" && (
                  <input type="text" value={keywords} aria-label={bot.triggerKeyword} disabled={busy}
                    onChange={(event) => setKeywords(event.target.value)} placeholder={bot.keywordsPlaceholder}
                    className="min-h-11 min-w-0 flex-1 rounded-md border border-input bg-background px-3 text-[16px] md:min-h-9 md:text-sm" />
                )}
                <button type="submit" disabled={busy || (newType === "keyword_match" && !keywords.trim())}
                  className="min-h-11 rounded-md border border-border px-3 text-sm font-medium hover:bg-muted disabled:opacity-50 md:min-h-9">
                  {bot.add}
                </button>
              </form>
            </div>
          </details>
        </>
      )}
      {replyError && <p className="text-sm text-destructive" role="alert">{bot.error}</p>}
      {config && <ChannelMessagePreview kind="whatsapp" layout={groupReplies ? "group" : "direct"}
        assistantName={assistantName} mentioned={mentioned} reaction={config.ackReaction} replies={previewReplies} />}
      {accessSlot === undefined ? access : accessSlot && createPortal(access, accessSlot)}
    </div>
  );
}

/** Keep the linked number and group roster current while the channel is open. */
function WhatsappCardSection({
  workspaceId,
  accessSlot,
  assistantName,
  onChatChanged,
  canManage = true,
}: {
  workspaceId: string;
  accessSlot?: HTMLDivElement | null;
  assistantName?: string;
  onChatChanged?: (enabled: boolean) => void;
  canManage?: boolean;
}) {
  const t = useT();
  const wa = t.studioPage.ingestRules.whatsapp;
  const [status, setStatus] = useState<Awaited<ReturnType<typeof getWhatsappIngest>> | null>(null);
  const [loadError, setLoadError] = useState(false);

  const refresh = useCallback(() => {
    getWhatsappIngest(workspaceId).then((next) => {
      setStatus(next);
      setLoadError(false);
    }).catch(() => setLoadError(true));
  }, [workspaceId]);

  useEffect(() => {
    if (!canManage) return;
    refresh();
    const onVisible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    window.addEventListener("focus", onVisible);
    document.addEventListener("visibilitychange", onVisible);
    const id = window.setInterval(onVisible, 30_000);
    return () => {
      window.removeEventListener("focus", onVisible);
      document.removeEventListener("visibilitychange", onVisible);
      window.clearInterval(id);
    };
  }, [canManage, refresh]);

  if (!canManage) {
    const note = <p className="text-sm text-muted-foreground">{wa.bot.adminOnly}</p>;
    return <>{note}{accessSlot && createPortal(note, accessSlot)}</>;
  }

  if (status?.connected === false) {
    return (
      <>
        <div className="space-y-3 rounded-lg border border-amber-500/30 bg-amber-500/5 px-4 py-3">
          <p className="text-sm text-amber-700 dark:text-amber-400">{wa.disconnectedNote}</p>
          <WhatsappConnectTab workspaceId={workspaceId} onConnected={refresh} initialMode="linked" />
        </div>
        {accessSlot && createPortal(<p className="text-sm text-muted-foreground">{wa.disconnectedNote}</p>, accessSlot)}
      </>
    );
  }

  return (
    <>
      {loadError && <p className="text-sm text-destructive" role="alert">{wa.loadError}</p>}
      <WhatsappRepliesSection workspaceId={workspaceId} groups={status?.groups}
        accessSlot={accessSlot} assistantName={assistantName} onChatChanged={onChatChanged} />
    </>
  );
}

/**
 * Assistant inbox management — the email channel's detail section: the
 * address, incoming access mode, exact sender routing, and mailbox authority.
 * Non-members always use the isolated external-guest lane, even when the
 * operator opens the inbox to anyone.
 */
export function EmailInboxSection({
  workspaceId,
  channel,
  inbox,
  assistants,
  onChannelUpdated,
  onChanged,
  accessSlot,
  routingSlot,
}: {
  workspaceId: string;
  channel: Channel;
  inbox: EmailInbox | null;
  assistants: StudioAssistantSummary[];
  onChannelUpdated?: (channel: Channel) => void;
  onChanged?: () => void | Promise<void>;
  accessSlot?: HTMLDivElement | null;
  routingSlot?: HTMLDivElement | null;
}) {
  const t = useT();
  const em = t.studioPage.channels.email;
  const address = inbox?.address ?? channel.displayName;
  const allowlist = inbox?.allowlist ?? [];
  const senderRoutes = inbox?.senderRoutes ?? [];
  const [newContact, setNewContact] = useState("");
  const [pending, setPending] = useState<string | null>(null);
  const mutation = useRef(false);
  const [errors, setErrors] = useState<Partial<Record<string, string>>>({});
  const [copied, setCopied] = useState(false);
  const [selectedHandlerId, setSelectedHandlerId] = useState(inbox?.assistantId ?? "");
  const [selectedAccessMode, setSelectedAccessMode] = useState(inbox?.accessMode ?? "allowlist");
  const assistantItems = useMemo(
    () => Object.fromEntries(assistants.map((assistant) => [assistant.id, assistant.name])),
    [assistants],
  );
  const senderRoutingItems = { __default__: em.defaultHandlerOption, ...assistantItems };
  const assistantName = assistants.find((assistant) => assistant.id === selectedHandlerId)?.name;

  useEffect(() => {
    setSelectedHandlerId(inbox?.assistantId ?? "");
  }, [inbox?.assistantId]);

  useEffect(() => {
    setSelectedAccessMode(inbox?.accessMode ?? "allowlist");
  }, [inbox?.accessMode]);

  function setError(scope: string, message?: string): void {
    setErrors((current) => ({ ...current, [scope]: message }));
  }

  async function copyAddress(): Promise<void> {
    setError("address");
    try {
      await navigator.clipboard.writeText(address);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setError("address", em.copyAddressError);
    }
  }

  async function save(scope: string, change: () => Promise<void>): Promise<boolean> {
    if (mutation.current) return false;
    mutation.current = true;
    setPending(scope);
    setError(scope);
    try {
      await change();
      return true;
    } catch {
      setError(scope, em.saveError);
      return false;
    } finally {
      mutation.current = false;
      setPending(null);
    }
  }

  function patchInbox(input: Omit<Parameters<typeof updateEmailInbox>[0], "workspaceId" | "channelId">) {
    return async () => {
      await updateEmailInbox({ ...input, workspaceId, channelId: channel.id });
      await onChanged?.();
    };
  }

  async function saveHandler(assistantId: string): Promise<void> {
    if (!assistantId || assistantId === selectedHandlerId || !Object.hasOwn(assistantItems, assistantId)) return;
    if (await save("handler", patchInbox({ assistantId }))) setSelectedHandlerId(assistantId);
  }

  async function saveAccessMode(accessMode: EmailInbox["accessMode"]): Promise<void> {
    if (accessMode === selectedAccessMode) return;
    if (await save("access", patchInbox({ accessMode }))) setSelectedAccessMode(accessMode);
  }

  async function saveIngest(enabled: boolean): Promise<void> {
    await save("ingest", async () => {
      const updated = await updateChannel(workspaceId, channel.id, {
        enabledCapabilities: enabled
          ? [...new Set([...channel.enabledCapabilities, "ingest" as const])]
          : channel.enabledCapabilities.filter((capability) => capability !== "ingest"),
      });
      onChannelUpdated?.(updated);
    });
  }

  async function addContact(): Promise<void> {
    const email = newContact.trim().toLowerCase();
    if (!email) return;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setError("routing", em.invalidAddress);
      return;
    }
    if (await save("routing", patchInbox({ allowlist: [...new Set([...allowlist, email])] }))) {
      setNewContact("");
    }
  }

  function errorText(scope: string) {
    return errors[scope] && <p className="text-sm text-destructive" role="alert">{errors[scope]}</p>;
  }

  const disabled = pending !== null;
  const selectClass = "min-h-11 w-full min-w-0 text-[16px] sm:w-auto sm:min-w-48 md:min-h-9 md:text-sm";
  const access = (
    <div className="space-y-4">
      <ChannelSettingRow label={em.accessModeLabel} help={
        <div className="space-y-2">
          <p>{selectedAccessMode === "allow_all" ? em.accessModeAnyoneHint : em.accessModeApprovedHint}</p>
          <p className="font-medium">{em.guestSafetyLabel}</p>
          <p>{em.guestSafetyHint}</p>
        </div>
      }>
        <Select
          value={selectedAccessMode}
          items={{ allowlist: em.accessModeApprovedOnly, allow_all: em.accessModeAnyone }}
          disabled={disabled}
          onValueChange={(value) => {
            if (value === "allowlist" || value === "allow_all") void saveAccessMode(value);
          }}
        >
          <SelectTrigger aria-label={em.accessModeLabel} size="sm" className={selectClass}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="allowlist">{em.accessModeApprovedOnly}</SelectItem>
            <SelectItem value="allow_all">{em.accessModeAnyone}</SelectItem>
          </SelectContent>
        </Select>
      </ChannelSettingRow>
      {errorText("access")}
      <section className="space-y-2 border-t border-border pt-4">
        <h3 className="text-sm font-semibold">{em.outboundActionsLabel}</h3>
        <WorkspaceConnectorToolList
          key={inbox?.connectorInstanceId}
          workspaceId={workspaceId}
          instanceId={inbox?.connectorInstanceId ?? undefined}
          connectorId="agentmail"
          tools={OFFICIAL_CONNECTOR_TOOLS.agentmail.filter(tool => tool.classification === "write").map(tool => ({
            name: tool.name,
            label: { agentmailSendMessage: em.sendEmailAction, agentmailCreateDraft: em.createDraftAction }[tool.name],
            classification: tool.classification,
            currentPolicy: tool.defaultPolicy,
            defaultPolicy: tool.defaultPolicy,
          }))}
          onPolicyError={() => setError("outbound", em.saveError)}
          onPolicySaved={() => setError("outbound")}
        />
        {errorText("outbound")}
      </section>
    </div>
  );

  const senderRules = (
    <section className="space-y-3">
      <h3 className="text-sm font-semibold">{em.senderRoutingLabel}</h3>
      <p className="text-sm text-muted-foreground">
        {selectedAccessMode === "allow_all" ? em.senderRoutingAnyoneHint : em.senderRoutingApprovedHint}
      </p>
      {allowlist.length > 0 && (
        <ul className="space-y-2">
          {allowlist.map((email) => {
            const route = senderRoutes.find((candidate) => candidate.email === email);
            const visibleAssistant = route && Object.hasOwn(assistantItems, route.assistantId) ? route.assistantId : "__default__";
            return (
              <li key={email} className="flex min-w-0 flex-wrap items-center gap-2 rounded-lg border border-border px-3 py-2">
                <span className="min-w-0 flex-1 basis-full break-all text-sm font-medium sm:basis-auto">{email}</span>
                <Select
                  value={visibleAssistant}
                  items={senderRoutingItems}
                  disabled={disabled}
                  onValueChange={(value) => {
                    if (!value || value === visibleAssistant) return;
                    const next = senderRoutes.filter((entry) => entry.email !== email);
                    if (value !== "__default__") next.push({ email, assistantId: value });
                    void save("routing", patchInbox({ senderRoutes: next }));
                  }}
                >
                  <SelectTrigger aria-label={format(em.senderAssistantLabel, { email })} size="sm" className={cn(selectClass, "w-auto flex-1 sm:flex-none")}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__default__">{em.defaultHandlerOption}</SelectItem>
                    {assistants.map((assistant) => (
                      <SelectItem key={assistant.id} value={assistant.id}>{assistant.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <button
                  type="button"
                  aria-label={format(em.removeSenderLabel, { email })}
                  disabled={disabled}
                  onClick={() => void save("routing", patchInbox({
                    allowlist: allowlist.filter((entry) => entry !== email),
                    senderRoutes: senderRoutes.filter((entry) => entry.email !== email),
                  }))}
                  className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50 md:min-h-9 md:min-w-9"
                >
                  <X className="size-4" aria-hidden />
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <form noValidate className="flex flex-wrap items-center gap-2" onSubmit={(event) => {
        event.preventDefault();
        void addContact();
      }}>
        <input
          type="email"
          aria-label={em.senderAddressLabel}
          value={newContact}
          onChange={(event) => setNewContact(event.target.value)}
          placeholder={em.contactPlaceholder}
          disabled={disabled}
          className="min-h-11 min-w-0 flex-1 rounded-md border border-input bg-background px-3 text-[16px] disabled:opacity-50 md:min-h-9 md:text-sm"
        />
        <button type="submit" disabled={disabled || !newContact.trim()}
          className="min-h-11 rounded-md border border-border px-3 text-sm font-medium hover:bg-muted disabled:opacity-50 md:min-h-9">
          {pending === "routing" ? em.saving : em.addContact}
        </button>
      </form>
      {errorText("routing")}
    </section>
  );

  return (
    <div className="space-y-3">
      <ChannelSettingRow label={em.addressLabel} hint={<span className="break-all">{address}</span>}>
        <button type="button" onClick={() => void copyAddress()}
          className="min-h-11 rounded-md border border-border px-3 text-sm font-medium hover:bg-muted md:min-h-9">
          {copied ? em.copied : em.copyAddress}
        </button>
      </ChannelSettingRow>
      {errorText("address")}
      <ChannelSettingRow label={em.handledByLabel} hint={em.handledByHint}>
        <Select
          value={assistantName ? selectedHandlerId : null}
          items={assistantItems}
          disabled={disabled || !assistants.length}
          onValueChange={(value) => {
            if (value) void saveHandler(value);
          }}
        >
          <SelectTrigger aria-label={em.handledByLabel} size="sm" className={selectClass}>
            <SelectValue className="truncate" placeholder={em.handledByPlaceholder} />
          </SelectTrigger>
          <SelectContent>
            {assistants.map((assistant) => (
              <SelectItem key={assistant.id} value={assistant.id}>{assistant.name}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </ChannelSettingRow>
      {errorText("handler")}
      <ConfigToggle label={em.brainIngestLabel} hint={em.brainIngestHint}
        checked={channel.enabledCapabilities.includes("ingest")} disabled={disabled}
        onChange={(enabled) => void saveIngest(enabled)} />
      {errorText("ingest")}
      {assistantName && <ChannelMessagePreview kind="email" assistantName={assistantName} />}
      {accessSlot === undefined ? access : accessSlot && createPortal(access, accessSlot)}
      {routingSlot === undefined ? senderRules : routingSlot && createPortal(senderRules, routingSlot)}
    </div>
  );
}
