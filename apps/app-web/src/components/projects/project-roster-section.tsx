"use client";

import { useId, useState } from "react";
import { Bot, Check, LoaderCircle, Pencil, Plus, UsersRound, X } from "lucide-react";
import { AssistantAvatar } from "@/components/assistant-avatar";
import { OrgAvatar } from "@/components/organization/org-visuals";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { format } from "@/lib/i18n/format";
import { Skeleton } from "@/components/skeleton";
import { useT } from "@/lib/i18n/client";

type RosterEntry = { id: string; name: string; projectRole?: "lead" | "member"; iconSeed?: number | null };

/** Legacy project assignments. Shared Project access is managed separately. [COMP:app-web/project-detail] */
export function ProjectRosterSection({ kind, assigned, candidates, onAssign, onRetry, canAdd = true }: {
  kind: "people" | "assistants";
  assigned: RosterEntry[];
  /** Undefined while loading, null when the workspace directory could not be read. */
  candidates: RosterEntry[] | undefined | null;
  onAssign?: (id: string, checked: boolean) => Promise<void>;
  onRetry: () => void;
  canAdd?: boolean;
}) {
  const t = useT().contextScope;
  const groupId = useId();
  const [manage, setManage] = useState(false);
  const [saving, setSaving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const people = kind === "people";
  const editing = people && Boolean(onAssign) && manage;
  const Icon = people ? UsersRound : Bot;
  const title = people ? t.projectDetailPeople : t.projectDetailAssistants;
  const rows = editing ? candidates : assigned;
  const byId = new Map(assigned.map(row => [row.id, row]));
  const showPicker = !people && Boolean(onAssign) && canAdd;
  const addOptions = showPicker
    ? candidates?.filter(row => !byId.has(row.id)).map(row => ({ value: row.id, label: row.name })) ?? []
    : [];
  const adding = Boolean(saving && !byId.has(saving));
  const AddIcon = adding ? LoaderCircle : Plus;
  const pickerId = `${groupId}-add`;
  const Row = editing ? "label" : "div";

  async function change(id: string, checked: boolean) {
    if (!onAssign || saving) return;
    setSaving(id);
    setError(null);
    try {
      await onAssign(id, checked);
      // Removing the focused row should leave a keyboard user in this roster.
      if (!people && !checked && document.activeElement === document.body) {
        const trigger = document.getElementById(pickerId) as HTMLButtonElement | null;
        (trigger && !trigger.disabled ? trigger : document.getElementById(groupId))?.focus({ preventScroll: true });
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t.updateFailed);
    } finally {
      setSaving(null);
    }
  }

  return <section aria-labelledby={groupId} className="min-w-0 px-3 py-2">
    <header className="flex min-h-9 items-center justify-between gap-2 pl-1">
      <h2 id={groupId} tabIndex={-1} className="flex min-w-0 items-center gap-2 text-sm font-semibold">
        <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />{title}
      </h2>
      {people && onAssign && <Button size="sm" variant={editing ? "secondary" : "ghost"}
        className="text-xs text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring"
        aria-labelledby={`${groupId}-action ${groupId}`} aria-controls={`${groupId}-rows`}
        aria-expanded={editing} aria-disabled={Boolean(saving)} onClick={() => {
          if (saving) return;
          setManage(!editing);
          setError(null);
        }}>
        {editing ? <Check aria-hidden className="size-3.5" /> : <Pencil aria-hidden className="size-3.5" />}
        <span id={`${groupId}-action`}>{editing ? t.projectRosterDone : t.projectRosterManage}</span>
      </Button>}
      {showPicker && <div className="relative min-w-0" title={candidates && !addOptions.length ? t.projectRosterNoAssistantsToAdd : undefined}>
        <AddIcon aria-hidden className={`pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground ${adding ? "motion-safe:animate-spin" : ""}`} />
        <SearchableSelect id={pickerId} value="" items={saving ? [] : addOptions}
          onValueChange={id => { if (addOptions.some(option => option.value === id)) void change(id, true); }}
          aria-label={t.sharedProjects.addAssistant} placeholder={t.sharedProjects.addAssistant}
          searchPlaceholder={t.projectRosterSearchAssistants}
          emptyMessage={saving ? t.projectRosterSaving : t.projectRosterNoMatches}
          disabled={!addOptions.length}
          className="h-7 w-auto max-w-full gap-1 border-transparent bg-transparent pl-7 pr-2 text-xs font-medium hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11"
          popupClassName="w-64 max-w-(--available-width) max-md:[&_input]:text-base max-md:[&_[role=option]]:min-h-11" />
      </div>}
    </header>
    <div id={`${groupId}-rows`}>
      {editing && <p className="px-1 pb-2 text-xs text-muted-foreground">{t.projectRosterAutosave}</p>}
      {rows === undefined && <Skeleton aria-busy="true" className="h-10 rounded-lg" />}
      {rows?.length ? <ul className="space-y-0.5">
          {rows.map(row => {
            const assignment = byId.get(row.id);
            const removeLabel = !people && onAssign ? format(t.projectRosterRemoveAssistant, { name: row.name }) : undefined;
            const nameId = `${groupId}-name-${row.id}`;
            return <li key={row.id}>
              <Row className={`flex min-h-10 min-w-0 items-center gap-2.5 rounded-lg px-1 py-1 text-sm ${editing ? "cursor-pointer hover:bg-muted/60" : ""}`}>
                {editing && <Checkbox aria-labelledby={nameId} checked={Boolean(assignment)} aria-disabled={Boolean(saving)}
                  onCheckedChange={checked => void change(row.id, checked)} />}
                {people ? <OrgAvatar name={row.name} seed={row.id} /> :
                  <span aria-hidden className="shrink-0"><AssistantAvatar id={row.id} name={row.name} iconSeed={row.iconSeed ?? undefined} size="sm" /></span>}
                <span id={nameId} className="min-w-0 flex-1 [overflow-wrap:anywhere]">{row.name}</span>
                {people && saving === row.id && <LoaderCircle aria-hidden className="size-3.5 shrink-0 text-muted-foreground motion-safe:animate-spin" />}
                {removeLabel && <Button size="icon-sm" variant="ghost" aria-label={removeLabel} title={removeLabel}
                  aria-disabled={Boolean(saving)} onClick={() => void change(row.id, false)}
                  className="text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring">
                  {saving === row.id ? <LoaderCircle aria-hidden className="size-3.5 motion-safe:animate-spin" /> : <X aria-hidden className="size-3.5" />}
                </Button>}
                {assignment?.projectRole && <span className="rounded-md bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                  {assignment.projectRole === "lead" ? t.projectDetailLead : t.projectDetailMember}
                </span>}
              </Row>
            </li>;
          })}
        </ul> : rows && <p className="px-1 py-2 text-sm text-muted-foreground">
          {editing ? t.projectRosterNoOptions : people ? t.projectDetailEmptyPeople : t.projectDetailEmptyAssistants}
        </p>}
      {(editing || showPicker) && candidates === null && <div role="alert" className="flex items-center gap-2 px-1 text-sm text-muted-foreground">
        {t.loadFailed}<Button size="sm" variant="ghost" onClick={onRetry}>{t.retryProjects}</Button>
      </div>}
      {error && <p role="alert" className="px-1 py-2 text-sm text-destructive">{error}</p>}
    </div>
  </section>;
}
