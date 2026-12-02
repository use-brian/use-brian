"use client";

import { useId, useState } from "react";
import { Checkbox } from "@/components/ui/checkbox";
import { Skeleton } from "@/components/skeleton";
import { listContextProjects } from "@/lib/api/context-scopes";
import { useCachedResource } from "@/lib/surface-cache";
import { surfaceDataKey } from "@/lib/surface-prefetch";
import { useT } from "@/lib/i18n/client";
import { format as fmt } from "@/lib/i18n";
import type {
  EventMatch,
  EventSubscription,
  CrmWorkflowEventCatalog,
  WorkspaceMemberOption,
} from "@/lib/api/workflow";
import {
  appendChip,
  MATCH_CAPS,
  type MatchField,
  removeChipAt,
} from "@/lib/workflow-match";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { EventOptionSelect } from "./event-option-select";
import { KindPill } from "./event-kind-pill";

/** Source-specific controls own their stored match keys; the generic editor
 * only exposes the remaining raw filters. */
export function EventMatchFields({ kind, match, onChange, workspaceId, members, catalog, disabled }: {
  kind: EventSubscription["source"]["type"];
  match: EventMatch;
  onChange: (next: EventMatch | undefined) => void;
  workspaceId: string | null;
  members: WorkspaceMemberOption[];
  catalog: CrmWorkflowEventCatalog;
  disabled?: boolean;
}) {
  const { workflowPage: { builder } } = useT();
  // Only controls that historically omit an empty match use this writer.
  const omitEmpty = (next: EventMatch) => onChange(anyMatchSet(next) ? next : undefined);
  if (kind === "crm") {
    return <CrmWatchFor match={match} catalog={catalog} onChange={omitEmpty} disabled={disabled} />;
  }
  return (
    <>
      {kind === "page" && (
        <>
          <PageWatchFor match={match} onChange={onChange} disabled={disabled} />
          <MemberPicker
            label={builder.eventPageChangedByLabel}
            hint={builder.eventPageChangedByHint}
            placeholder={builder.eventPageChangedByAdd}
            value={match.fromActors ?? []}
            options={members}
            onChange={(ids) => onChange({ ...match, fromActors: ids.length ? ids : undefined })}
            disabled={disabled}
          />
        </>
      )}
      {kind === "task" && (
        <>
          <TaskWatchFor match={match} onChange={omitEmpty} disabled={disabled} />
          <TaskProjectPicker
            workspaceId={workspaceId}
            value={match.taskProjectIds ?? []}
            onChange={(ids) => omitEmpty({ ...match, taskProjectIds: ids.length ? ids : undefined })}
            disabled={disabled}
          />
          <MatchChipFields fields={TASK_TAG_FILTERS} match={match} onChange={onChange} disabled={disabled} />
          <MemberPicker
            label={builder.eventTaskAssigneeLabel}
            hint={builder.eventTaskAssigneeHint}
            placeholder={builder.eventTaskAssigneeAdd}
            value={match.mentions ?? []}
            options={members}
            onChange={(ids) => onChange({ ...match, mentions: ids.length ? ids : undefined })}
            disabled={disabled}
          />
        </>
      )}
      <MatchEditor
        match={match}
        onChange={omitEmpty}
        showRawFilters={kind !== "page" && kind !== "task"}
        disabled={disabled}
      />
    </>
  );
}

function anyMatchSet(m: EventMatch): boolean {
  return (
    !!m.keywords?.length ||
    !!m.fromActors?.length ||
    !!m.inChannels?.length ||
    !!m.mentions?.length ||
    !!m.tags?.length ||
    !!m.currentTags?.length ||
    !!m.taskProjectIds?.length ||
    m.fromBots === true
  );
}

function CrmWatchFor({
  match,
  catalog,
  onChange,
  disabled,
}: {
  match: EventMatch;
  catalog: CrmWorkflowEventCatalog;
  onChange: (next: EventMatch) => void;
  disabled?: boolean;
}) {
  const t = useT();
  const selectedTypes = match.inChannels ?? [];
  const selectedKeys = match.tags ?? [];
  const remainingKeys = catalog.stableKeys.filter((item) => !selectedKeys.includes(item.key));
  const items = remainingKeys.map((item) => ({
    value: item.key,
    label: `${item.label} (${item.kind})`,
  }));
  const toggleType = (eventType: string) => {
    const next = selectedTypes.includes(eventType)
      ? selectedTypes.filter((item) => item !== eventType)
      : [...selectedTypes, eventType];
    onChange({ ...match, inChannels: next.length ? next : undefined });
  };
  return (
    <div className="flex flex-col gap-3">
      <div>
        <div className="text-xs font-medium text-muted-foreground">
          {t.workflowPage.builder.eventCrmTypesLabel}
        </div>
        <div className="mt-1.5 flex flex-wrap gap-1">
          {catalog.eventTypes.map((eventType) => (
            <KindPill
              key={eventType}
              label={t.workflowPage.builder.eventCrmEventLabels[eventType as keyof typeof t.workflowPage.builder.eventCrmEventLabels] ?? eventType}
              active={selectedTypes.includes(eventType)}
              disabled={disabled}
              onClick={() => toggleType(eventType)}
            />
          ))}
        </div>
        <p className="mt-1 text-[11px] text-muted-foreground/80">
          {t.workflowPage.builder.eventCrmTypesHint}
        </p>
      </div>
      <div>
        <div className="text-xs font-medium text-muted-foreground">
          {t.workflowPage.builder.eventCrmStableKeysLabel}
        </div>
        {selectedKeys.length > 0 && (
          <ul className="my-1.5 flex flex-wrap gap-1">
            {selectedKeys.map((key) => (
              <li key={key} className="flex items-center gap-1 rounded-full border border-primary/20 bg-primary/10 px-2 py-0.5 text-xs text-primary">
                <span>{catalog.stableKeys.find((item) => item.key === key)?.label ?? key}</span>
                <button
                  type="button"
                  onClick={() => {
                    const next = selectedKeys.filter((item) => item !== key);
                    onChange({ ...match, tags: next.length ? next : undefined });
                  }}
                  disabled={disabled}
                  aria-label={t.workflowPage.builder.eventMatchChipRemove}
                >
                  ×
                </button>
              </li>
            ))}
          </ul>
        )}
        {remainingKeys.length > 0 && (
          <EventOptionSelect
            items={items}
            onValueChange={(value) => {
              if (typeof value === "string" && value) {
                onChange({ ...match, tags: [...selectedKeys, value] });
              }
            }}
            disabled={disabled}
            placeholder={t.workflowPage.builder.eventCrmStableKeysPlaceholder}
          >
            {remainingKeys.map((item) => (
              <SelectItem key={`${item.kind}:${item.key}`} value={item.key}>
                {item.label} ({item.kind})
              </SelectItem>
            ))}
          </EventOptionSelect>
        )}
        <p className="mt-1 text-[11px] text-muted-foreground/80">
          {t.workflowPage.builder.eventCrmStableKeysHint}
        </p>
      </div>
      <label className="flex items-center gap-2 text-xs text-muted-foreground">
        <input
          type="checkbox"
          checked={match.fromBots === true}
          onChange={(event) => onChange({ ...match, fromBots: event.target.checked || undefined })}
          disabled={disabled}
          className="size-3.5 rounded border-border"
        />
        {t.workflowPage.builder.eventCrmIncludeAutomated}
      </label>
    </div>
  );
}

/**
 * The two-option "Watch for" toggle on a page source. It owns the lifecycle
 * action, stored as `match.inChannels`: "a page is created or moved under it"
 * → `['created', 'moved']`; "this page is updated" → `['updated']`. (The raw
 * `inChannels` chips are hidden for page sources — this is the only control.)
 */
function PageWatchFor({
  match,
  onChange,
  disabled,
}: {
  match: EventMatch;
  onChange: (next: EventMatch) => void;
  disabled?: boolean;
}) {
  const t = useT();
  const mode: "children" | "updated" = (match.inChannels ?? []).includes(
    "updated",
  )
    ? "updated"
    : "children";
  const setMode = (next: "children" | "updated") =>
    onChange({
      ...match,
      inChannels: next === "updated" ? ["updated"] : ["created", "moved"],
    });
  return (
    <div className="flex flex-col gap-1.5">
      <div className="text-xs font-medium text-muted-foreground">
        {t.workflowPage.builder.eventPageWatchForLabel}
      </div>
      <WatchForOption
        label={t.workflowPage.builder.eventPageWatchChildren}
        active={mode === "children"}
        disabled={disabled}
        onSelect={() => setMode("children")}
      />
      <WatchForOption
        label={t.workflowPage.builder.eventPageWatchUpdated}
        active={mode === "updated"}
        disabled={disabled}
        onSelect={() => setMode("updated")}
      />
    </div>
  );
}

function MemberPicker({
  label,
  hint,
  placeholder,
  value,
  options,
  onChange,
  disabled,
}: {
  label: string;
  hint: string;
  placeholder: string;
  value: string[];
  options: WorkspaceMemberOption[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
}) {
  const t = useT();
  const labelFor = (id: string) =>
    options.find((o) => o.id === id)?.label ?? id;
  // Only members not already chosen are selectable in the dropdown.
  const remaining = options.filter((o) => !value.includes(o.id));
  const items = remaining.map((o) => ({ value: o.id, label: o.label }));
  return (
    <div className="flex flex-col gap-1.5">
      <div className="text-xs font-medium text-muted-foreground">
        {label}
      </div>
      <p className="text-[11px] text-muted-foreground/80">
        {hint}
      </p>
      {value.length > 0 && (
        <ul className="flex flex-wrap gap-1">
          {value.map((id) => (
            <li
              key={id}
              className="flex items-center gap-1 text-xs px-2 py-0.5 rounded-full bg-primary/10 text-primary border border-primary/20"
            >
              <span>{labelFor(id)}</span>
              <button
                type="button"
                onClick={() => onChange(value.filter((x) => x !== id))}
                disabled={disabled}
                aria-label={t.workflowPage.builder.eventMatchChipRemove}
                className="text-primary/70 hover:text-primary disabled:opacity-50"
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
      {options.length === 0 ? (
        <div className="text-xs text-muted-foreground/80 italic">
          {t.workflowPage.builder.eventPageChangedByEmpty}
        </div>
      ) : (
        remaining.length > 0 && (
          <EventOptionSelect
            items={items}
            // Always reset to placeholder — this is an "add" action, not a
            // single-value bound select.
            value={undefined}
            onValueChange={(v) => {
              if (v) onChange([...value, v]);
            }}
            disabled={disabled}
            placeholder={placeholder}
          >
            {remaining.map((o) => (
              <SelectItem key={o.id} value={o.id}>
                {o.label}
              </SelectItem>
            ))}
          </EventOptionSelect>
        )
      )}
    </div>
  );
}

function WatchForOption({
  label,
  active,
  disabled,
  onSelect,
}: {
  label: string;
  active: boolean;
  disabled?: boolean;
  onSelect: () => void;
}) {
  return (
    <label className="flex items-center gap-2 text-xs cursor-pointer">
      <input
        type="radio"
        checked={active}
        onChange={onSelect}
        disabled={disabled}
        className="accent-primary"
      />
      <span className={active ? "text-foreground" : "text-muted-foreground"}>
        {label}
      </span>
    </label>
  );
}

/** The task lifecycle actions the `TaskWatchFor` control offers, in display
 *  order. Mirrors `TASK_LIFECYCLE_ACTIONS` (core task-event-trigger.ts). */
const TASK_WATCH_ACTIONS = [
  "created",
  "tagged",
  "status_changed",
  "completed",
  "blocked",
  "reopened",
  "assigned",
  "updated",
] as const;
type TaskWatchAction = (typeof TASK_WATCH_ACTIONS)[number];

/**
 * The "Watch for" multi-select on a task source. It owns the lifecycle
 * actions, stored as `match.inChannels`. Matching is set-intersection on the
 * server (one write can carry several actions), so any checked action fires.
 * Nothing checked = no action constraint (any task activity). The raw
 * `inChannels` chips are hidden for task sources — this is the only control.
 */
function TaskWatchFor({
  match,
  onChange,
  disabled,
}: {
  match: EventMatch;
  onChange: (next: EventMatch) => void;
  disabled?: boolean;
}) {
  const t = useT();
  const labels: Record<TaskWatchAction, string> = {
    created: t.workflowPage.builder.eventTaskActionCreated,
    tagged: t.workflowPage.builder.eventTaskActionTagged,
    status_changed: t.workflowPage.builder.eventTaskActionStatusChanged,
    completed: t.workflowPage.builder.eventTaskActionCompleted,
    blocked: t.workflowPage.builder.eventTaskActionBlocked,
    reopened: t.workflowPage.builder.eventTaskActionReopened,
    assigned: t.workflowPage.builder.eventTaskActionAssigned,
    updated: t.workflowPage.builder.eventTaskActionUpdated,
  };
  const selected = new Set(match.inChannels ?? []);
  const toggle = (action: TaskWatchAction) => {
    const next = new Set(selected);
    if (next.has(action)) next.delete(action);
    else next.add(action);
    const list = TASK_WATCH_ACTIONS.filter((a) => next.has(a));
    onChange({ ...match, inChannels: list.length ? list : undefined });
  };
  return (
    <div className="flex flex-col gap-1.5">
      <div className="text-xs font-medium text-muted-foreground">
        {t.workflowPage.builder.eventTaskWatchForLabel}
      </div>
      <p className="text-[11px] text-muted-foreground/80">
        {t.workflowPage.builder.eventTaskWatchForHint}
      </p>
      <div className="flex flex-wrap gap-x-4 gap-y-1.5">
        {TASK_WATCH_ACTIONS.map((action) => (
          <label
            key={action}
            className="flex items-center gap-1.5 text-xs cursor-pointer"
          >
            <Checkbox
              aria-label={labels[action]}
              checked={selected.has(action)}
              onCheckedChange={() => toggle(action)}
              disabled={disabled}
            />
            <span
              className={
                selected.has(action) ? "text-foreground" : "text-muted-foreground"
              }
            >
              {labels[action]}
            </span>
          </label>
        ))}
      </div>
    </div>
  );
}

/** Saved IDs are draft data; the registry only supplies labels and new choices. */
function TaskProjectPicker({
  workspaceId,
  value,
  onChange,
  disabled,
}: {
  workspaceId: string | null;
  value: string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
}) {
  const { workflowPage: { builder: t } } = useT();
  const hintId = useId();
  const registry = useCachedResource(surfaceDataKey("projects", workspaceId), () =>
    listContextProjects(workspaceId!, true),
  );
  const projects = registry.data ?? [];
  const eligible = projects.filter((project) =>
    project.status === "active" && project.shared?.status === "active" &&
    (project.shared.myRole === "owner" || project.shared.myRole === "participant"),
  );
  const selected = new Set(value.map((id) => id.toLowerCase()));
  const remaining = eligible.filter((project) => !selected.has(project.id.toLowerCase()));
  return (
    <fieldset className="flex min-w-0 flex-col gap-1.5" aria-describedby={hintId}>
      <legend className="text-xs font-medium text-muted-foreground">{t.eventTaskProjectsLabel}</legend>
      <p id={hintId} className="text-[11px] text-muted-foreground/80">{t.eventTaskProjectsHint}</p>
      {value.length > 0 && (
        <ul className="flex flex-wrap gap-1">
          {value.map((id) => {
            const name = projects.find((project) => project.id.toLowerCase() === id.toLowerCase())?.name ?? id;
            const label = registry.data && !registry.error && !eligible.some((project) => project.id.toLowerCase() === id.toLowerCase())
              ? fmt(t.eventTaskProjectUnavailable, { name })
              : name;
            return (
              <li key={id} className="flex max-w-full items-center rounded-lg border border-border bg-muted pl-2 text-xs">
                <span className="min-w-0 [overflow-wrap:anywhere]">{label}</span>
                <button
                  type="button"
                  aria-label={fmt(t.eventTaskProjectRemove, { name: label })}
                  className="min-h-7 min-w-7 shrink-0 rounded-lg hover:bg-accent disabled:opacity-50 max-md:min-h-11 max-md:min-w-11 [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11"
                  onClick={() => onChange(value.filter((projectId) => projectId !== id))}
                  disabled={disabled}
                >
                  ×
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {workspaceId && registry.loading && <Skeleton className="h-11 w-full max-w-md md:h-8" />}
      {registry.error !== undefined ? (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <p role="status">{t.eventTaskProjectsLoadError}</p>
          <button
            type="button"
            className="min-h-7 rounded border border-border px-2 hover:bg-muted disabled:opacity-50 max-md:min-h-11 [@media(pointer:coarse)]:min-h-11"
            onClick={() => void registry.refresh()}
            disabled={registry.revalidating}
          >
            {t.eventTaskProjectsRetry}
          </button>
        </div>
      ) : remaining.length > 0 && value.length < 64 ? (
        <Select
          items={remaining.map((project) => ({ value: project.id, label: project.name }))}
          value={null}
          onValueChange={(id) => {
            if (id && remaining.some((project) => project.id === id)) onChange([...value, id]);
          }}
          disabled={disabled}
        >
          <SelectTrigger aria-label={t.eventTaskProjectsAdd} className="w-full max-w-md">
            <SelectValue placeholder={t.eventTaskProjectsAdd} />
          </SelectTrigger>
          <SelectContent>
            {remaining.map((project) => (
              <SelectItem key={project.id} value={project.id}>{project.name}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : registry.data && eligible.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t.eventTaskProjectsEmpty}</p>
      ) : null}
    </fieldset>
  );
}

// ── Match editor ──────────────────────────────────────────────────────────

function MatchEditor({
  match,
  onChange,
  showRawFilters,
  disabled,
}: {
  match: EventMatch;
  onChange: (next: EventMatch) => void;
  showRawFilters: boolean;
  disabled?: boolean;
}) {
  const t = useT();
  return (
    <div className="flex flex-col gap-3 pt-1 border-t border-border/60">
      <div>
        <div className="text-xs font-medium text-muted-foreground">
          {t.workflowPage.builder.eventMatchHeading}
        </div>
        <p className="text-[11px] text-muted-foreground/80">
          {t.workflowPage.builder.eventMatchAllHint}
        </p>
      </div>
      <MatchChipFields
        fields={showRawFilters ? RAW_FILTERS : KEYWORD_FILTER}
        match={match}
        onChange={onChange}
        disabled={disabled}
      />
      <label className="flex items-start gap-2 text-xs cursor-pointer">
        <input
          type="checkbox"
          checked={match.fromBots === true}
          onChange={(e) =>
            onChange({ ...match, fromBots: e.target.checked || undefined })
          }
          disabled={disabled}
          className="mt-0.5 accent-primary"
        />
        <span>
          <span className="font-medium">
            {t.workflowPage.builder.eventMatchFromBotsLabel}
          </span>
          <br />
          <span className="text-muted-foreground">
            {t.workflowPage.builder.eventMatchFromBotsHint}
          </span>
        </span>
      </label>
    </div>
  );
}

const CHIP_COPY = {
  keywords: ["eventMatchKeywordsLabel", "eventMatchKeywordsHint"],
  fromActors: ["eventMatchFromActorsLabel", "eventMatchFromActorsHint"],
  inChannels: ["eventMatchInChannelsLabel", "eventMatchInChannelsHint"],
  mentions: ["eventMatchMentionsLabel", "eventMatchMentionsHint"],
  tags: ["eventTaskTagsLabel", "eventTaskTagsHint"],
  currentTags: ["eventTaskCurrentTagsLabel", "eventTaskCurrentTagsHint"],
} as const satisfies Record<MatchField, readonly [string, string]>;

const KEYWORD_FILTER = ["keywords"] as const;
const RAW_FILTERS = [...KEYWORD_FILTER, "fromActors", "inChannels", "mentions"] as const;
const TASK_TAG_FILTERS = ["tags", "currentTags"] as const;

function MatchChipFields({ fields, match, onChange, disabled }: {
  fields: readonly MatchField[];
  match: EventMatch;
  onChange: (next: EventMatch) => void;
  disabled?: boolean;
}) {
  const { workflowPage: { builder } } = useT();
  return fields.map((field) => {
    const [label, hint] = CHIP_COPY[field];
    return (
      <ChipInput
        key={field}
        field={field}
        label={builder[label]}
        hint={builder[hint]}
        values={match[field] ?? []}
        onChange={(next) => onChange({ ...match, [field]: next.length ? next : undefined })}
        disabled={disabled}
      />
    );
  });
}

function ChipInput({
  field,
  label,
  hint,
  values,
  onChange,
  disabled,
}: {
  field: MatchField;
  label: string;
  hint: string;
  values: string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
}) {
  const t = useT();
  const [draft, setDraft] = useState("");
  const cap = MATCH_CAPS[field];
  const atCap = values.length >= cap;

  const commit = () => {
    const next = appendChip(values, draft, field);
    if (next !== values) onChange(next);
    setDraft("");
  };

  return (
    <div className="flex flex-col gap-1">
      <label className="text-xs font-medium text-muted-foreground">
        {label}
      </label>
      <p className="text-[11px] text-muted-foreground/80">{hint}</p>
      {values.length > 0 && (
        <ul className="flex flex-wrap gap-1">
          {values.map((v, idx) => (
            <li
              key={`${v}-${idx}`}
              className="flex items-center gap-1 text-xs px-2 py-0.5 rounded-full bg-primary/10 text-primary border border-primary/20"
            >
              <span className="font-mono">{v}</span>
              <button
                type="button"
                onClick={() => onChange(removeChipAt(values, idx))}
                disabled={disabled}
                aria-label={t.workflowPage.builder.eventMatchChipRemove}
                className="text-primary/70 hover:text-primary disabled:opacity-50"
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
      <input
        type="text"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === ",") {
            e.preventDefault();
            commit();
          } else if (
            e.key === "Backspace" &&
            draft === "" &&
            values.length > 0
          ) {
            onChange(values.slice(0, -1));
          }
        }}
        onBlur={() => {
          if (draft.trim()) commit();
        }}
        placeholder={
          atCap
            ? fmt(t.workflowPage.builder.eventMatchCapReached, { cap })
            : t.workflowPage.builder.eventMatchChipPlaceholder
        }
        disabled={disabled || atCap}
        className="px-3 py-1.5 bg-background border border-border rounded-md text-[16px] md:text-sm outline-none focus:ring-2 focus:ring-ring max-w-md disabled:opacity-60"
      />
    </div>
  );
}
