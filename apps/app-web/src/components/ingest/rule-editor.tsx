"use client";


import { jsonRequest } from "@/lib/api/_json-request";
import { publicRuntimeConfig } from "@/lib/runtime-public-config";
/**
 * Inline editor for one connector instance's `ingest_rules` rows.
 *
 * Ported from `apps/web/src/components/ingest/rule-editor.tsx` for the app
 * consolidation (docs/architecture/features/doc.md §9 #5, CHUNK 4).
 *
 * app-web deltas vs apps/web:
 *   - Native `<select>`/`<option>` dropdowns are replaced with the project's
 *     `Select` primitive (root CLAUDE.md bans native selects outside the
 *     table-cell property editor).
 *   - `confirm()` is replaced with `confirmDialog()` (themed, Promise-returning).
 *   - Read rows are human-readable: filter labels + value chips (placeholder
 *     tokens resolved to copy) + spelled-out schedules via the pure
 *     `@/lib/ingest-rule-display` helpers ([COMP:app-web/ingest-rule-display]).
 *     The raw JSON/cron stay the editing surface (and the chips' tooltip).
 *
 * Backend surface: POST /api/ingest/sources/:instanceId/rules, PATCH
 * /api/ingest/rules/:ruleId, DELETE /api/ingest/rules/:ruleId
 * (packages/api/src/routes/ingest.ts). The filter_params field is a
 * free-form JSON object — its shape depends on filter_type and is
 * documented per filter in the placeholder hint.
 *
 * Spec: docs/architecture/brain/ingest-pipeline.md → "Rules engine" +
 * "Per-rule Episode sensitivity override".
 *
 * [COMP:app-web/studio-ingest-rule-editor]
 */

import { useState, useMemo, useEffect } from "react";
import { Pencil, Trash2 } from "lucide-react";
import { authFetch } from "@/lib/auth-fetch";
import { useT } from "@/lib/i18n/client";
import {
  describeCronSchedule,
  humanizeFilterParams,
} from "@/lib/ingest-rule-display";
import { confirmDialog } from "@/components/ui/confirm-dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ContextScopePicker } from "@/components/context/context-scope-picker";
import { ContextScopeChips } from "@/components/context/context-scope-chips";
import {
  listContextProjects,
  listContextTeams,
  type ContextProject,
  type ContextTeam,
} from "@/lib/api/context-scopes";

const API_URL = publicRuntimeConfig().apiUrl ?? "http://localhost:4000";

export type EditableRule = {
  id: string;
  ruleOrder: number;
  filterType: string;
  filterParams: Record<string, unknown>;
  routingMode: "realtime" | "scheduled" | "drop";
  routingSchedule: string | null;
  routingTimezone: string;
  alert: boolean;
  episodeSensitivity: "public" | "internal" | "confidential" | null;
  contextGroupId: string | null;
  contextProjectId: string | null;
};

type DraftRule = {
  filterType: string;
  filterParamsText: string;
  routingMode: "realtime" | "scheduled" | "drop";
  routingSchedule: string;
  routingTimezone: string;
  alert: boolean;
  episodeSensitivity: "" | "public" | "internal" | "confidential";
  contextGroupId: string | null;
  contextProjectId: string | null;
  ruleOrder: string;
};

type Props = {
  instanceId: string;
  source: string;
  rules: EditableRule[];
  onChange: (next: EditableRule[]) => void;
  workspaceId: string;
};

const ROUTING_MODES = ["realtime", "scheduled", "drop"] as const;
const SENSITIVITY_OPTIONS = ["public", "internal", "confidential"] as const;

/**
 * Filter-type vocabulary per source. The engine + adapters define the
 * available filters; we surface the union of universal + source-specific
 * ones in the dropdown, with `always` always available as the catchall.
 * Unknown filter types still render — operators can type any string into
 * the input field below (the engine gracefully skips unknown ones).
 */
const FILTER_TYPES_BY_SOURCE: Record<string, string[]> = {
  slack: ["channel_match", "is_dm", "is_mention", "user_match", "always", "keyword_match", "mention_of", "user_flag"],
  gmail: ["sender_match", "sender_domain", "subject_contains", "to_match", "label_match", "always", "keyword_match", "user_flag"],
  github: ["event_type", "repo_match", "actor_match", "branch_match", "always"],
  calendar: ["attendee_match", "organizer_match", "subject_contains", "is_recurring", "always"],
  fathom: ["meeting_subject_contains", "attendee_match", "always"],
};

function defaultDraft(suggestedOrder: number): DraftRule {
  return {
    filterType: "always",
    filterParamsText: "{}",
    routingMode: "scheduled",
    routingSchedule: "0 9 * * 1-5",
    routingTimezone: "UTC",
    alert: false,
    episodeSensitivity: "",
    contextGroupId: null,
    contextProjectId: null,
    ruleOrder: String(suggestedOrder),
  };
}

function ruleToDraft(rule: EditableRule): DraftRule {
  return {
    filterType: rule.filterType,
    filterParamsText: JSON.stringify(rule.filterParams, null, 2),
    routingMode: rule.routingMode,
    routingSchedule: rule.routingSchedule ?? "",
    routingTimezone: rule.routingTimezone,
    alert: rule.alert,
    episodeSensitivity: rule.episodeSensitivity ?? "",
    contextGroupId: rule.contextGroupId,
    contextProjectId: rule.contextProjectId,
    ruleOrder: String(rule.ruleOrder),
  };
}

type DraftPayload = {
  filterType: string;
  filterParams: Record<string, unknown>;
  routingMode: "realtime" | "scheduled" | "drop";
  routingSchedule: string | null;
  routingTimezone: string;
  alert: boolean;
  episodeSensitivity: "public" | "internal" | "confidential" | null;
  workspaceId?: string;
  contextGroupId: string | null;
  contextProjectId: string | null;
  ruleOrder?: number;
};

function parseDraft(
  draft: DraftRule,
  includeOrder: boolean,
): { ok: true; value: DraftPayload } | { ok: false; reason: string } {
  let filterParams: unknown;
  try {
    filterParams = JSON.parse(draft.filterParamsText || "{}");
  } catch {
    return { ok: false, reason: "filter-params-json" };
  }
  if (
    filterParams === null ||
    typeof filterParams !== "object" ||
    Array.isArray(filterParams)
  ) {
    return { ok: false, reason: "filter-params-shape" };
  }
  if (draft.routingMode === "scheduled" && !draft.routingSchedule.trim()) {
    return { ok: false, reason: "schedule-required" };
  }
  if (draft.routingMode !== "scheduled" && draft.routingSchedule.trim()) {
    return { ok: false, reason: "schedule-not-allowed" };
  }
  let ruleOrder: number | undefined;
  if (includeOrder) {
    const n = Number(draft.ruleOrder);
    if (!Number.isInteger(n) || n < 0) {
      return { ok: false, reason: "rule-order" };
    }
    ruleOrder = n;
  }
  return {
    ok: true,
    value: {
      filterType: draft.filterType,
      filterParams: filterParams as Record<string, unknown>,
      routingMode: draft.routingMode,
      routingSchedule:
        draft.routingMode === "scheduled" ? draft.routingSchedule.trim() : null,
      routingTimezone: draft.routingTimezone.trim() || "UTC",
      alert: draft.alert,
      episodeSensitivity: draft.episodeSensitivity === "" ? null : draft.episodeSensitivity,
      contextGroupId: draft.contextGroupId,
      contextProjectId: draft.contextProjectId,
      ruleOrder,
    },
  };
}

function paramsHint(filterType: string): string {
  switch (filterType) {
    case "channel_match":
      return '{"values":["C0ABC1234"]}';
    case "is_mention":
    case "user_match":
    case "actor_match":
    case "sender_match":
    case "mention_of":
    case "to_match":
    case "attendee_match":
    case "organizer_match":
      return '{"values":["U0XYZ987","alice@acme.com"]}';
    case "keyword_match":
    case "subject_contains":
    case "meeting_subject_contains":
      return '{"keywords":["urgent","asap"]}';
    case "event_type":
      return '{"values":["pull_request.merged"]}';
    case "user_flag":
      return '{"values":[":bookmark:","/save"]}';
    case "is_dm":
    case "is_recurring":
    case "always":
      return "{}";
    default:
      return "{}";
  }
}

/**
 * One routing rule as a standalone read card — a when/then block:
 * header (order + the filter's label + Edit/Delete), body (the matched
 * values as chips, placeholder tokens resolved), footer (the routing
 * outcome: mode, spelled-out schedule, alert + sensitivity badges).
 * Display-only; the stored rule is untouched and the raw JSON stays one
 * hover away (chips tooltip) and remains the editing surface.
 */
function RuleCard({
  rule,
  busy,
  onEdit,
  onDelete,
  teams,
  projects,
}: {
  rule: EditableRule;
  busy: boolean;
  onEdit: () => void;
  onDelete: () => void;
  teams: ContextTeam[];
  projects: ContextProject[];
}) {
  const t = useT();
  const ingestCopy = t.studioPage.ingestRules;
  const copy = ingestCopy.editor;
  const filterLabel =
    (ingestCopy.filters as Record<string, string>)[rule.filterType] ??
    rule.filterType;
  const params = humanizeFilterParams(rule.filterParams, {
    ":workspace_members": ingestCopy.placeholderValues.workspaceMembers,
    ":crm_contacts": ingestCopy.placeholderValues.crmContacts,
  });
  const spelledSchedule = rule.routingSchedule
    ? describeCronSchedule(rule.routingSchedule, copy.schedule)
    : null;
  const tzSuffix =
    rule.routingTimezone && rule.routingTimezone !== "UTC"
      ? ` · ${rule.routingTimezone}`
      : "";

  return (
    <div className="rounded-lg border border-border px-3.5 py-2.5">
      {/* WHEN — what the rule matches. */}
      <div className="flex items-start gap-2">
        <span className="mt-px w-5 shrink-0 text-right font-mono text-[11px] text-muted-foreground/70">
          {rule.ruleOrder}
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-xs font-medium">{filterLabel}</div>
          {params.kind !== "none" && (
            <div
              className="mt-1 flex flex-wrap items-center gap-1"
              title={JSON.stringify(rule.filterParams)}
            >
              {params.kind === "items" ? (
                params.items.map((item, i) => (
                  <span
                    key={`${item}-${i}`}
                    className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground"
                  >
                    {item}
                  </span>
                ))
              ) : (
                <span className="break-all font-mono text-[10px] text-muted-foreground/70">
                  {params.json}
                </span>
              )}
            </div>
          )}
        </div>
        {/* Row actions: 44px with an icon on a phone (M3), the bare text
            links on `sm+` where a pointer can land on 11px. */}
        <div className="flex shrink-0 items-center gap-1 sm:gap-2">
          <button
            onClick={onEdit}
            disabled={busy}
            className="inline-flex h-11 items-center gap-1 rounded-md px-2 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40 sm:h-auto sm:px-0 sm:hover:bg-transparent"
          >
            <Pencil className="size-3.5 sm:hidden" aria-hidden />
            {copy.editAction}
          </button>
          <button
            onClick={onDelete}
            disabled={busy}
            className="inline-flex h-11 items-center gap-1 rounded-md px-2 text-[11px] text-muted-foreground hover:bg-muted hover:text-destructive disabled:opacity-40 sm:h-auto sm:px-0 sm:hover:bg-transparent"
          >
            <Trash2 className="size-3.5 sm:hidden" aria-hidden />
            {copy.deleteAction}
          </button>
        </div>
      </div>

      {/* THEN — where matches go. Indented under the label (order col + gap). */}
      <div className="mt-2 flex flex-wrap items-center gap-1.5 pl-7">
        <span
          className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${
            rule.routingMode === "realtime"
              ? "text-primary bg-primary/10"
              : rule.routingMode === "scheduled"
                ? "text-blue-600 dark:text-blue-400 bg-blue-500/10"
                : "text-muted-foreground bg-muted"
          }`}
        >
          {ingestCopy.routing[rule.routingMode]}
        </span>
        {rule.routingSchedule &&
          (spelledSchedule ? (
            <span
              className="text-[11px] text-muted-foreground"
              title={rule.routingSchedule}
            >
              {spelledSchedule}
              {tzSuffix}
            </span>
          ) : (
            <code className="font-mono text-[10px] text-muted-foreground/70">
              {rule.routingSchedule}
              {tzSuffix}
            </code>
          ))}
        {rule.alert && (
          <span className="rounded bg-amber-500/10 px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-amber-600 dark:text-amber-400">
            {ingestCopy.alertBadge}
          </span>
        )}
        {rule.episodeSensitivity && (
          <span className="text-[10px] uppercase tracking-wide text-amber-600 dark:text-amber-400">
            {rule.episodeSensitivity}
          </span>
        )}
      </div>
      <div className="mt-2 pl-7">
        <ContextScopeChips
          teamId={rule.contextGroupId}
          projectId={rule.contextProjectId}
          teams={teams}
          projects={projects}
        />
      </div>
    </div>
  );
}

export function IngestRuleEditor({ instanceId, source, rules, onChange, workspaceId }: Props) {
  const t = useT();
  const ingestCopy = t.studioPage.ingestRules;
  const copy = ingestCopy.editor;

  // Display-only vocabulary for the draft form's dropdowns: filter-type and
  // routing-mode labels. Raw identifiers stay the stored payload.
  const filterLabel = (filterType: string): string =>
    (ingestCopy.filters as Record<string, string>)[filterType] ?? filterType;

  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState<DraftRule | null>(null);
  const [addingDraft, setAddingDraft] = useState<DraftRule | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [teams, setTeams] = useState<ContextTeam[]>([]);
  const [projects, setProjects] = useState<ContextProject[]>([]);

  useEffect(() => {
    let cancelled = false;
    void Promise.all([listContextTeams(workspaceId), listContextProjects(workspaceId)])
      .then(([nextTeams, nextProjects]) => {
        if (!cancelled) { setTeams(nextTeams); setProjects(nextProjects); }
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [workspaceId]);

  const filterTypeOptions = useMemo(
    () => FILTER_TYPES_BY_SOURCE[source] ?? ["always"],
    [source],
  );

  function startEdit(rule: EditableRule) {
    setEditingId(rule.id);
    setDraft(ruleToDraft(rule));
    setAddingDraft(null);
    setError(null);
  }

  function cancelEdit() {
    setEditingId(null);
    setDraft(null);
    setError(null);
  }

  function startAdd() {
    const nextOrder = rules.length === 0 ? 0 : Math.max(...rules.map((r) => r.ruleOrder)) + 1;
    setAddingDraft(defaultDraft(nextOrder));
    setEditingId(null);
    setDraft(null);
    setError(null);
  }

  function cancelAdd() {
    setAddingDraft(null);
    setError(null);
  }

  function reasonToCopy(reason: string): string {
    switch (reason) {
      case "filter-params-json":
        return copy.errors.filterParamsJson;
      case "filter-params-shape":
        return copy.errors.filterParamsShape;
      case "schedule-required":
        return copy.errors.scheduleRequired;
      case "schedule-not-allowed":
        return copy.errors.scheduleNotAllowed;
      case "rule-order":
        return copy.errors.ruleOrder;
      default:
        return copy.errors.unknown;
    }
  }

  async function saveEdit() {
    if (!editingId || !draft) return;
    const parsed = parseDraft(draft, true);
    if (!parsed.ok) {
      setError(reasonToCopy(parsed.reason));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await authFetch(`${API_URL}/api/ingest/rules/${editingId}`, jsonRequest("PATCH", { ...parsed.value, workspaceId }));
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: unknown };
        throw new Error(typeof body?.error === "string" ? body.error : copy.errors.unknown);
      }
      const data = (await res.json()) as { rule: EditableRule };
      onChange(
        rules
          .map((r) => (r.id === editingId ? data.rule : r))
          .sort((a, b) => a.ruleOrder - b.ruleOrder),
      );
      cancelEdit();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function saveAdd() {
    if (!addingDraft) return;
    const parsed = parseDraft(addingDraft, true);
    if (!parsed.ok) {
      setError(reasonToCopy(parsed.reason));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await authFetch(
        `${API_URL}/api/ingest/sources/${instanceId}/rules`,
        jsonRequest("POST", { ...parsed.value, workspaceId }),
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: unknown };
        throw new Error(typeof body?.error === "string" ? body.error : copy.errors.unknown);
      }
      const data = (await res.json()) as { rule: EditableRule };
      onChange([...rules, data.rule].sort((a, b) => a.ruleOrder - b.ruleOrder));
      cancelAdd();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function deleteRule(ruleId: string) {
    const ok = await confirmDialog({
      description: copy.deleteConfirm,
      confirmLabel: copy.deleteAction,
      cancelLabel: copy.cancel,
      variant: "destructive",
    });
    if (!ok) return;
    setBusy(true);
    setError(null);
    try {
      const res = await authFetch(`${API_URL}/api/ingest/rules/${ruleId}`, {
        method: "DELETE",
      });
      if (!res.ok && res.status !== 204) {
        throw new Error(copy.errors.deleteFailed);
      }
      onChange(rules.filter((r) => r.id !== ruleId));
      if (editingId === ruleId) cancelEdit();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function renderDraftForm(
    current: DraftRule,
    update: (d: DraftRule) => void,
    onSave: () => void,
    onCancel: () => void,
  ) {
    // A rule can carry a type outside this source's vocabulary
    // (agent-written); keep it selectable when editing. The `items` maps let
    // the collapsed trigger render the human label instead of the raw value.
    const ftOptions = filterTypeOptions.includes(current.filterType)
      ? filterTypeOptions
      : [current.filterType, ...filterTypeOptions];
    const ftItems = Object.fromEntries(ftOptions.map((ft) => [ft, filterLabel(ft)]));
    const routingItems = Object.fromEntries(
      ROUTING_MODES.map((m) => [m, ingestCopy.routing[m]]),
    );
    const sensitivityItems = {
      __default__: copy.sensitivityDefault,
      ...Object.fromEntries(SENSITIVITY_OPTIONS.map((s) => [s, s])),
    };
    return (
      <div className="flex flex-col gap-2 rounded-lg border border-border px-3.5 py-3">
        <div className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
          <label className="flex flex-col gap-1">
            <span className="text-muted-foreground">{copy.labels.ruleOrder}</span>
            <input
              type="number"
              min={0}
              value={current.ruleOrder}
              onChange={(e) => update({ ...current, ruleOrder: e.target.value })}
              className="bg-muted px-2 py-1 rounded border border-border text-[16px] md:text-xs focus:outline-none"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-muted-foreground">{copy.labels.filterType}</span>
            <Select
              value={current.filterType}
              items={ftItems}
              onValueChange={(v) => {
                if (v) update({ ...current, filterType: v });
              }}
            >
              <SelectTrigger size="sm" className="text-[16px] md:text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {ftOptions.map((ft) => (
                  <SelectItem key={ft} value={ft}>{filterLabel(ft)}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
        </div>

        <label className="flex flex-col gap-1 text-xs">
          <span className="text-muted-foreground">{copy.labels.filterParams}</span>
          <textarea
            value={current.filterParamsText}
            onChange={(e) => update({ ...current, filterParamsText: e.target.value })}
            placeholder={paramsHint(current.filterType)}
            spellCheck={false}
            rows={3}
            className="bg-muted px-2 py-1 rounded border border-border font-mono text-[16px] md:text-[11px] focus:outline-none"
          />
          <span className="text-[10px] text-muted-foreground/70">
            {copy.labels.filterParamsHint.replace("{example}", paramsHint(current.filterType))}
          </span>
        </label>

        <div className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
          <label className="flex flex-col gap-1">
            <span className="text-muted-foreground">{copy.labels.routingMode}</span>
            <Select
              value={current.routingMode}
              items={routingItems}
              onValueChange={(v) => {
                if (v === "realtime" || v === "scheduled" || v === "drop") {
                  update({
                    ...current,
                    routingMode: v,
                    routingSchedule:
                      v === "scheduled" ? current.routingSchedule : "",
                  });
                }
              }}
            >
              <SelectTrigger size="sm" className="text-[16px] md:text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {ROUTING_MODES.map((m) => (
                  <SelectItem key={m} value={m}>{ingestCopy.routing[m]}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-muted-foreground">{copy.labels.sensitivity}</span>
            <Select
              value={current.episodeSensitivity || "__default__"}
              items={sensitivityItems}
              onValueChange={(v) =>
                update({
                  ...current,
                  episodeSensitivity:
                    v === "__default__" ? "" : (v as DraftRule["episodeSensitivity"]),
                })
              }
            >
              <SelectTrigger size="sm" className="text-[16px] md:text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__default__">{copy.sensitivityDefault}</SelectItem>
                {SENSITIVITY_OPTIONS.map((s) => (
                  <SelectItem key={s} value={s}>{s}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
        </div>

        {current.routingMode === "scheduled" && (
          <div className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
            <label className="flex flex-col gap-1">
              <span className="text-muted-foreground">{copy.labels.routingSchedule}</span>
              <input
                type="text"
                value={current.routingSchedule}
                onChange={(e) => update({ ...current, routingSchedule: e.target.value })}
                placeholder="0 9 * * 1-5"
                className="bg-muted px-2 py-1 rounded border border-border font-mono text-[16px] md:text-[11px] focus:outline-none"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-muted-foreground">{copy.labels.routingTimezone}</span>
              <input
                type="text"
                value={current.routingTimezone}
                onChange={(e) => update({ ...current, routingTimezone: e.target.value })}
                placeholder="UTC"
                className="bg-muted px-2 py-1 rounded border border-border text-[16px] md:text-xs focus:outline-none"
              />
            </label>
          </div>
        )}

        <label className="flex items-center gap-2 text-xs">
          <input
            type="checkbox"
            checked={current.alert}
            onChange={(e) => update({ ...current, alert: e.target.checked })}
            className="accent-primary"
          />
          <span className="text-muted-foreground">{copy.labels.alert}</span>
        </label>

        <ContextScopePicker
          teams={teams}
          projects={projects}
          teamId={current.contextGroupId}
          projectId={current.contextProjectId}
          onTeamChange={(contextGroupId) => update({ ...current, contextGroupId })}
          onProjectChange={(contextProjectId) => update({ ...current, contextProjectId })}
          disabled={busy}
        />

        <div className="flex items-center gap-2 pt-1">
          <button
            onClick={onSave}
            disabled={busy}
            className="inline-flex h-11 items-center text-xs font-medium bg-action text-action-foreground px-3 rounded-lg hover:bg-action/90 disabled:opacity-40 sm:h-7"
          >
            {busy ? copy.saving : copy.save}
          </button>
          <button
            onClick={onCancel}
            disabled={busy}
            className="inline-flex h-11 items-center text-xs font-medium border border-border text-muted-foreground px-3 rounded-lg hover:bg-muted disabled:opacity-40 sm:h-7"
          >
            {copy.cancel}
          </button>
          {error && <span className="text-[11px] text-destructive">{error}</span>}
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      {rules.length === 0 && !addingDraft ? (
        <p className="text-[11px] text-muted-foreground italic">{copy.emptyRules}</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {rules.map((rule) => (
            <li key={rule.id}>
              {editingId === rule.id && draft ? (
                renderDraftForm(draft, setDraft as (d: DraftRule) => void, saveEdit, cancelEdit)
              ) : (
                <RuleCard
                  rule={rule}
                  busy={busy}
                  onEdit={() => startEdit(rule)}
                  onDelete={() => deleteRule(rule.id)}
                  teams={teams}
                  projects={projects}
                />
              )}
            </li>
          ))}
        </ul>
      )}

      {addingDraft ? (
        renderDraftForm(addingDraft, setAddingDraft as (d: DraftRule) => void, saveAdd, cancelAdd)
      ) : (
        <button
          onClick={startAdd}
          disabled={busy}
          className="self-start text-[11px] font-medium text-primary hover:underline disabled:opacity-40"
        >
          {copy.addAction}
        </button>
      )}
    </div>
  );
}
