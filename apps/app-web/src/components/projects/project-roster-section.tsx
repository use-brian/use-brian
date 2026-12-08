"use client";

import { useId, useState } from "react";
import { Bot, LoaderCircle, Plus, UsersRound, X } from "lucide-react";
import { AssistantAvatar } from "@/components/assistant-avatar";
import { OrgAvatar } from "@/components/organization/org-visuals";
import { Button } from "@/components/ui/button";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { format } from "@/lib/i18n/format";
import { useT } from "@/lib/i18n/client";

type RosterEntry = { id: string; name: string; projectRole?: "lead" | "member"; iconSeed?: number | null; hint?: string | null };

/** Legacy project assignments. Shared Project access is managed separately. [COMP:app-web/project-detail] */
export function ProjectRosterSection({ kind, assigned, candidates, onAssign, onRetry, canAdd }: {
  kind: "people" | "assistants";
  assigned: RosterEntry[];
  /** Undefined while loading, null when the workspace directory could not be read. */
  candidates: RosterEntry[] | undefined | null;
  onAssign?: (id: string, checked: boolean) => Promise<void>;
  onRetry: () => void;
  canAdd: boolean;
}) {
  const t = useT().contextScope;
  const groupId = useId();
  const [saving, setSaving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const people = kind === "people";
  const Icon = people ? UsersRound : Bot;
  const title = people ? t.projectDetailPeople : t.projectDetailAssistants;
  const showPicker = Boolean(onAssign) && canAdd;
  const assignedIds = new Set(assigned.map(row => row.id));
  const adding = Boolean(saving && !assignedIds.has(saving));
  const AddIcon = adding || candidates === undefined ? LoaderCircle : Plus;
  const pickerId = `${groupId}-add`;

  function avatar(row: RosterEntry) {
    return people ? <OrgAvatar name={row.name} seed={row.id} /> :
      <AssistantAvatar id={row.id} name={row.name} iconSeed={row.iconSeed ?? undefined} size="sm" />;
  }

  const options = showPicker
    ? (candidates ?? []).filter(row => !assignedIds.has(row.id)).map(row => ({
      value: row.id, label: row.name, hint: row.hint ?? undefined, icon: avatar(row),
    }))
    : [];

  async function change(id: string, checked: boolean) {
    if (!onAssign || saving) return;
    setSaving(id);
    setError(null);
    try {
      await onAssign(id, checked);
      // Removing the focused row should leave a keyboard user in this roster.
      if (!checked && document.activeElement === document.body) {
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
    <h2 id={groupId} tabIndex={-1} className="flex min-h-9 items-center gap-2 px-1 text-sm font-semibold">
      <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />{title}
    </h2>
    {assigned.length ? <ul className="space-y-0.5">
      {assigned.map(row => {
        const removeLabel = format(t.projectRosterRemove, { name: row.name });
        return <li key={row.id} className="flex min-h-10 min-w-0 items-center gap-2.5 rounded-lg px-1 py-1 text-sm">
          <span aria-hidden className="shrink-0">{avatar(row)}</span>
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{row.name}</span>
          {row.projectRole && <span className="rounded-md bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
            {row.projectRole === "lead" ? t.projectDetailLead : t.projectDetailMember}
          </span>}
          {onAssign && <Button size="icon-sm" variant="ghost" aria-label={removeLabel} title={removeLabel}
            aria-disabled={Boolean(saving)} onClick={() => void change(row.id, false)}
            className="text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring">
            {saving === row.id ? <LoaderCircle aria-hidden className="size-3.5 motion-safe:animate-spin" /> : <X aria-hidden className="size-3.5" />}
          </Button>}
        </li>;
      })}
    </ul> : <p className="px-1 py-2 text-sm text-muted-foreground">
      {people ? t.projectDetailEmptyPeople : t.projectDetailEmptyAssistants}
    </p>}
    {showPicker && <div className="relative mt-1"
      title={candidates && !options.length ? (people ? t.projectRosterNoPeopleToAdd : t.projectRosterNoAssistantsToAdd) : undefined}>
      <AddIcon aria-hidden className={`pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground ${AddIcon === LoaderCircle ? "motion-safe:animate-spin" : ""}`} />
      <SearchableSelect id={pickerId} value="" items={saving ? [] : options} align="start"
        onValueChange={id => { if (options.some(option => option.value === id)) void change(id, true); }}
        aria-label={people ? t.sharedProjects.addPerson : t.sharedProjects.addAssistant} placeholder={t.projectRosterAdd}
        searchPlaceholder={people ? t.projectRosterSearchPeople : t.projectRosterSearchAssistants}
        emptyMessage={saving ? t.projectRosterSaving : t.projectRosterNoMatches}
        disabled={!options.length}
        className="h-8 w-full border-0 bg-transparent pl-7 pr-2 text-sm font-medium hover:bg-muted focus-visible:bg-muted focus-visible:underline focus-visible:underline-offset-4 data-[popup-open]:bg-muted max-md:min-h-11"
        popupClassName="w-(--anchor-width) min-w-0 max-w-(--available-width) max-md:[&_input]:text-base max-md:[&_[role=option]]:min-h-11" />
    </div>}
    {showPicker && candidates === null && <div role="alert" className="flex items-center gap-2 px-1 text-sm text-muted-foreground">
      {t.loadFailed}<Button size="sm" variant="ghost" onClick={onRetry}>{t.retryProjects}</Button>
    </div>}
    {error && <p role="alert" className="px-1 py-2 text-sm text-destructive">{error}</p>}
  </section>;
}
