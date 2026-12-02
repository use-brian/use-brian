"use client";

/**
 * Event trigger fields (app-web) — source picker (connector instance /
 * channel integration) plus a `match` form per source. A workflow can
 * subscribe to multiple sources in one trigger; each row is its own
 * collapsible `(source, match)` subscription.
 *
 * Ported from `apps/web/src/components/workflow/event-trigger-fields.tsx`
 * (app consolidation §5a). The dispatcher
 * (`createWorkflowEventDispatcher` in
 * `packages/core/src/workflow/event-trigger.ts`) drives a single fire
 * per workflow per event even when several subscriptions match — that's
 * a runtime invariant, not something this editor needs to model.
 *
 * Spec: docs/architecture/features/workflow.md → Event trigger UI.
 * [COMP:app-web/workflow]
 */

import { useEffect, useState } from "react";
import { useT } from "@/lib/i18n/client";
import type {
  EventSubscription,
  CrmWorkflowEventCatalog,
  WorkflowTrigger,
  WorkspaceChannelOption,
  WorkspaceConnectorOption,
  WorkspaceMemberOption,
  WorkspacePageOption,
} from "@/lib/api/workflow";
import {
  listWorkspaceChannelOptions,
  listWorkspaceConnectorOptions,
  listWorkspaceMemberOptions,
  listWorkspacePageOptions,
  listCrmWorkflowEventCatalog,
} from "@/lib/api/workflow";
import { SelectItem } from "@/components/ui/select";
import { EventOptionSelect } from "./event-option-select";
import { KindPill } from "./event-kind-pill";
import { EventMatchFields } from "./event-match-fields";
import { isImageIcon } from "@use-brian/shared/page-icon";

type Props = {
  workspaceId: string | null;
  trigger: Extract<WorkflowTrigger, { kind: "event" }>;
  onChange: (next: WorkflowTrigger) => void;
  disabled?: boolean;
};

export function EventTriggerFields({
  workspaceId,
  trigger,
  onChange,
  disabled,
}: Props) {
  const t = useT();
  const [connectors, setConnectors] = useState<WorkspaceConnectorOption[]>([]);
  const [channels, setChannels] = useState<WorkspaceChannelOption[]>([]);
  const [pages, setPages] = useState<WorkspacePageOption[]>([]);
  const [members, setMembers] = useState<WorkspaceMemberOption[]>([]);
  const [crmCatalog, setCrmCatalog] = useState<CrmWorkflowEventCatalog>({
    eventTypes: [], stableKeys: [],
  });

  useEffect(() => {
    if (!workspaceId) return;
    let cancelled = false;
    void (async () => {
      const [cList, chList, pgList, mList, crmList] = await Promise.all([
        listWorkspaceConnectorOptions(workspaceId),
        listWorkspaceChannelOptions(workspaceId),
        listWorkspacePageOptions(workspaceId),
        listWorkspaceMemberOptions(workspaceId),
        listCrmWorkflowEventCatalog(workspaceId).catch(() => ({ eventTypes: [], stableKeys: [] })),
      ]);
      if (cancelled) return;
      setConnectors(cList);
      setChannels(chList);
      setPages(pgList);
      setMembers(mList);
      setCrmCatalog(crmList);
    })();
    return () => {
      cancelled = true;
    };
  }, [workspaceId]);

  const setSources = (sources: EventSubscription[]) =>
    onChange({ ...trigger, event: { sources } });

  const addSource = () => {
    // Default to a connector source if any are connected; otherwise
    // channel; otherwise a placeholder connector that's invalid until
    // the user wires one up.
    const first = connectors.find((c) => c.connected);
    const fallbackChannel = channels[0];
    const newSub: EventSubscription = first
      ? {
          source: {
            type: "connector",
            connectorInstanceId: first.id,
            provider: first.provider,
          },
        }
      : fallbackChannel
        ? {
            source: {
              type: "channel",
              channelIntegrationId: fallbackChannel.id,
              channel: fallbackChannel.channelType,
            },
          }
        : {
            source: {
              type: "connector",
              connectorInstanceId: "",
              provider: "",
            },
          };
    setSources([...trigger.event.sources, newSub]);
  };

  const removeSource = (idx: number) => {
    setSources(trigger.event.sources.filter((_, i) => i !== idx));
  };

  const updateSource = (idx: number, next: EventSubscription) => {
    const list = trigger.event.sources.slice();
    list[idx] = next;
    setSources(list);
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between">
        <label className="text-xs font-medium text-muted-foreground">
          {t.workflowPage.builder.eventSourcesHeading}
        </label>
        <button
          type="button"
          onClick={addSource}
          disabled={disabled}
          className="text-xs px-2 py-1 rounded border border-border hover:bg-muted disabled:opacity-50"
        >
          {t.workflowPage.builder.eventSourceAddBtn}
        </button>
      </div>

      {trigger.event.sources.length === 0 ? (
        <div className="text-xs text-muted-foreground italic">
          {t.workflowPage.builder.eventSourceEmpty}
        </div>
      ) : (
        <ul className="flex flex-col gap-3">
          {trigger.event.sources.map((sub, idx) => (
            <li
              key={idx}
              className="border border-border rounded-md p-3 bg-muted/30 flex flex-col gap-3"
            >
              <SourceRow
                sub={sub}
                connectors={connectors}
                channels={channels}
                pages={pages}
                crmCatalog={crmCatalog}
                onChange={(next) => updateSource(idx, next)}
                onRemove={() => removeSource(idx)}
                disabled={disabled}
              />
              <EventMatchFields
                kind={sub.source.type}
                match={sub.match ?? {}}
                onChange={(match) => updateSource(idx, { ...sub, match })}
                workspaceId={workspaceId}
                members={members}
                catalog={crmCatalog}
                disabled={disabled}
              />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ── Source row ────────────────────────────────────────────────────────────

const SOURCE_KINDS = [
  ["connector", "eventSourceKindConnector"],
  ["channel", "eventSourceKindChannel"],
  ["page", "eventSourceKindPage"],
  ["task", "eventSourceKindTask"],
  ["crm", "eventSourceKindCrm"],
] as const;

function SourceRow({
  sub,
  connectors,
  channels,
  pages,
  crmCatalog,
  onChange,
  onRemove,
  disabled,
}: {
  sub: EventSubscription;
  connectors: WorkspaceConnectorOption[];
  channels: WorkspaceChannelOption[];
  pages: WorkspacePageOption[];
  crmCatalog: CrmWorkflowEventCatalog;
  onChange: (next: EventSubscription) => void;
  onRemove: () => void;
  disabled?: boolean;
}) {
  const t = useT();
  const kind = sub.source.type;

  const setKind = (next: EventSubscription["source"]["type"]) => {
    if (next === kind) return;
    // `inChannels` is kind-specific (channel ids for connector/channel, the
    // lifecycle-action mode for page/task), so reset it on a kind switch;
    // Drop the task-only tag and Project home filters too.
    const carriedMatch = sub.match
      ? {
          ...sub.match,
          inChannels: undefined,
          tags: undefined,
          currentTags: undefined,
          taskProjectIds: undefined,
        }
      : undefined;
    if (next === "task") {
      onChange({
        source: { type: "task" },
        // Default to the routing-tag headline case: fires when a task is
        // created with (or later gains) a matching tag. `TaskWatchFor` and
        // the tags chips refine it.
        match: { ...carriedMatch, inChannels: ["created", "tagged"] },
      });
      return;
    }
    if (next === "crm") {
      onChange({ source: { type: "crm" }, match: carriedMatch });
      return;
    }
    if (next === "connector") {
      const first = connectors.find((c) => c.connected) ?? connectors[0];
      onChange({
        source: first
          ? {
              type: "connector",
              connectorInstanceId: first.id,
              provider: first.provider,
            }
          : { type: "connector", connectorInstanceId: "", provider: "" },
        match: carriedMatch,
      });
    } else if (next === "channel") {
      const first = channels[0];
      onChange({
        source: first
          ? {
              type: "channel",
              channelIntegrationId: first.id,
              channel: first.channelType,
            }
          : { type: "channel", channelIntegrationId: "", channel: "" },
        match: carriedMatch,
      });
    } else {
      const first = pages[0];
      onChange({
        source: { type: "page", pageId: first ? first.id : "" },
        // Default the page mode to "a page is created or moved under it" (the
        // headline case); the `PageWatchFor` toggle flips it to "updated".
        match: { ...carriedMatch, inChannels: ["created", "moved"] },
      });
    }
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs font-medium text-muted-foreground">
          {t.workflowPage.builder.eventSourceKindLabel}
        </span>
        {SOURCE_KINDS.map(([type, label]) => (
          <KindPill
            key={type}
            label={t.workflowPage.builder[label]}
            active={kind === type}
            disabled={disabled}
            onClick={() => setKind(type)}
          />
        ))}
        <button
          type="button"
          onClick={onRemove}
          disabled={disabled}
          className="ml-auto text-xs text-red-600 dark:text-red-400 hover:underline disabled:opacity-50"
        >
          {t.workflowPage.builder.eventSourceRemove}
        </button>
      </div>
      {kind === "connector" && (
        <ConnectorPicker
          value={
            sub.source.type === "connector"
              ? sub.source.connectorInstanceId
              : ""
          }
          options={connectors}
          onChange={(id, provider) =>
            onChange({
              source: {
                type: "connector",
                connectorInstanceId: id,
                provider,
              },
              match: sub.match,
            })
          }
          disabled={disabled}
        />
      )}
      {kind === "channel" && (
        <ChannelPicker
          value={
            sub.source.type === "channel" ? sub.source.channelIntegrationId : ""
          }
          options={channels}
          onChange={(id, channel) =>
            onChange({
              source: {
                type: "channel",
                channelIntegrationId: id,
                channel,
              },
              match: sub.match,
            })
          }
          disabled={disabled}
        />
      )}
      {kind === "page" && (
        <PagePicker
          value={sub.source.type === "page" ? sub.source.pageId : ""}
          options={pages}
          onChange={(id) =>
            onChange({
              source: { type: "page", pageId: id },
              match: sub.match,
            })
          }
          disabled={disabled}
        />
      )}
      {kind === "task" && (
        <div className="text-[11px] text-muted-foreground/80">
          {t.workflowPage.builder.eventTaskSourceHint}
        </div>
      )}
      {kind === "crm" && (
        <div className="text-[11px] text-muted-foreground/80">
          {crmCatalog.eventTypes.length
            ? t.workflowPage.builder.eventCrmSourceHint
            : t.workflowPage.builder.eventCrmCatalogUnavailable}
        </div>
      )}
    </div>
  );
}

function ConnectorPicker({
  value,
  options,
  onChange,
  disabled,
}: {
  value: string;
  options: WorkspaceConnectorOption[];
  onChange: (id: string, provider: string) => void;
  disabled?: boolean;
}) {
  const t = useT();
  if (options.length === 0) {
    return (
      <div className="text-xs text-amber-700 dark:text-amber-400">
        {t.workflowPage.builder.eventSourceNoConnectors}
      </div>
    );
  }
  // `items` lets base-ui render the selected connector's NAME on the trigger
  // (otherwise it shows the raw connector_instance id until the dropdown opens).
  const items = options.map((o) => ({
    value: o.id,
    label: `${o.label} (${o.provider})`,
  }));
  return (
    <EventOptionSelect
      items={items}
      value={value || undefined}
      onValueChange={(v) => {
        if (!v) return;
        const opt = options.find((o) => o.id === v);
        if (opt) onChange(opt.id, opt.provider);
      }}
      disabled={disabled}
      placeholder={t.workflowPage.builder.eventSourcePickConnector}
    >
      {options.map((o) => (
        <SelectItem key={o.id} value={o.id} disabled={!o.connected}>
          {o.label} ({o.provider})
          {o.connected ? "" : ` ${t.workflowPage.builder.eventSourceNotConnected}`}
        </SelectItem>
      ))}
    </EventOptionSelect>
  );
}

function ChannelPicker({
  value,
  options,
  onChange,
  disabled,
}: {
  value: string;
  options: WorkspaceChannelOption[];
  onChange: (id: string, channel: string) => void;
  disabled?: boolean;
}) {
  const t = useT();
  if (options.length === 0) {
    return (
      <div className="text-xs text-amber-700 dark:text-amber-400">
        {t.workflowPage.builder.eventSourceNoChannels}
      </div>
    );
  }
  // `items` lets base-ui render the selected channel's NAME on the trigger
  // (otherwise it shows the raw integration/session id until the dropdown opens).
  // Web options are authorized chats (including workflow/assistant surfaces):
  // preserve their session UUID and `web` channel exactly like installed bots.
  const items = options.map((o) => ({
    value: o.id,
    label: `${o.displayName} (${o.channelType})`,
  }));
  return (
    <EventOptionSelect
      items={items}
      value={value || undefined}
      onValueChange={(v) => {
        if (!v) return;
        const opt = options.find((o) => o.id === v);
        if (opt) onChange(opt.id, opt.channelType);
      }}
      disabled={disabled}
      placeholder={t.workflowPage.builder.eventSourcePickChannel}
    >
      {options.map((o) => (
        <SelectItem key={o.id} value={o.id}>
          {o.displayName} ({o.channelType})
        </SelectItem>
      ))}
    </EventOptionSelect>
  );
}

function PagePicker({
  value,
  options,
  onChange,
  disabled,
}: {
  value: string;
  options: WorkspacePageOption[];
  onChange: (id: string) => void;
  disabled?: boolean;
}) {
  const t = useT();
  if (options.length === 0) {
    return (
      <div className="text-xs text-amber-700 dark:text-amber-400">
        {t.workflowPage.builder.eventSourceNoPages}
      </div>
    );
  }
  // `items` lets base-ui render the selected page's NAME on the trigger even
  // before the dropdown is first opened (when editing a saved workflow); without
  // it `SelectValue` falls back to the raw id.
  const items = options.map((o) => ({
    value: o.id,
    label: `${o.icon && !isImageIcon(o.icon) ? `${o.icon} ` : ""}${o.label}`,
  }));
  return (
    <div className="flex flex-col gap-1">
      <EventOptionSelect
        items={items}
        value={value || undefined}
        onValueChange={(v) => {
          if (v) onChange(v);
        }}
        disabled={disabled}
        placeholder={t.workflowPage.builder.eventSourcePickPage}
      >
        {options.map((o) => (
          <SelectItem key={o.id} value={o.id}>
            {o.icon && !isImageIcon(o.icon) ? `${o.icon} ` : ""}
            {o.label}
          </SelectItem>
        ))}
      </EventOptionSelect>
    </div>
  );
}
