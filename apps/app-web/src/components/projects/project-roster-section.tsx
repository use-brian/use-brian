"use client";

import { useId, useState } from "react";
import { Bot, Check, LoaderCircle, Pencil, UsersRound } from "lucide-react";
import { AssistantAvatar } from "@/components/assistant-avatar";
import { OrgAvatar } from "@/components/organization/org-visuals";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Skeleton } from "@/components/skeleton";
import { useT } from "@/lib/i18n/client";

type RosterEntry = { id: string; name: string; projectRole?: "lead" | "member"; iconSeed?: number | null };

/** Legacy project assignments. Shared Project access is managed separately. [COMP:app-web/project-detail] */
export function ProjectRosterSection({ kind, assigned, candidates, onAssign, onRetry }: {
  kind: "people" | "assistants";
  assigned: RosterEntry[];
  /** Undefined while loading, null when the workspace directory could not be read. */
  candidates: RosterEntry[] | undefined | null;
  onAssign?: (id: string, checked: boolean) => Promise<void>;
  onRetry: () => void;
}) {
  const t = useT().contextScope;
  const groupId = useId();
  const [manage, setManage] = useState(false);
  const [saving, setSaving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const editing = Boolean(onAssign) && manage;
  const people = kind === "people";
  const Icon = people ? UsersRound : Bot;
  const title = people ? t.projectDetailPeople : t.projectDetailAssistants;
  const rows = editing ? candidates : assigned;
  const byId = new Map(assigned.map(row => [row.id, row]));
  const Row = editing ? "label" : "div";

  async function change(id: string, checked: boolean) {
    if (!onAssign || saving) return;
    setSaving(id);
    setError(null);
    try {
      await onAssign(id, checked);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t.updateFailed);
    } finally {
      setSaving(null);
    }
  }

  return <section aria-labelledby={groupId} className="min-w-0 px-3 py-2">
    <header className="flex min-h-9 items-center justify-between gap-2 pl-1">
      <h2 id={groupId} className="flex min-w-0 items-center gap-2 text-sm font-semibold">
        <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />{title}
      </h2>
      {onAssign && <Button size="sm" variant={editing ? "secondary" : "ghost"}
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
    </header>
    <div id={`${groupId}-rows`}>
      {editing && <p className="px-1 pb-2 text-xs text-muted-foreground">{t.projectRosterAutosave}</p>}
      {rows === undefined ? <Skeleton aria-busy="true" className="h-10 rounded-lg" />
        : rows === null ? <div role="alert" className="flex items-center gap-2 px-1 text-sm text-muted-foreground">
          {t.loadFailed}<Button size="sm" variant="ghost" onClick={onRetry}>{t.retryProjects}</Button>
        </div> : rows.length ? <ul className="space-y-0.5">
          {rows.map(row => {
            const assignment = byId.get(row.id);
            const nameId = `${groupId}-name-${row.id}`;
            return <li key={row.id}>
              <Row className={`flex min-h-10 min-w-0 items-center gap-2.5 rounded-lg px-1 py-1 text-sm ${editing ? "cursor-pointer hover:bg-muted/60" : ""}`}>
                {editing && <Checkbox aria-labelledby={nameId} checked={Boolean(assignment)} aria-disabled={Boolean(saving)}
                  onCheckedChange={checked => void change(row.id, checked)} />}
                {people ? <OrgAvatar name={row.name} seed={row.id} /> :
                  <span aria-hidden className="shrink-0"><AssistantAvatar id={row.id} name={row.name} iconSeed={row.iconSeed ?? undefined} size="sm" /></span>}
                <span id={nameId} className="min-w-0 flex-1 [overflow-wrap:anywhere]">{row.name}</span>
                {saving === row.id && <LoaderCircle aria-hidden className="size-3.5 shrink-0 text-muted-foreground motion-safe:animate-spin" />}
                {assignment?.projectRole && <span className="rounded-md bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                  {assignment.projectRole === "lead" ? t.projectDetailLead : t.projectDetailMember}
                </span>}
              </Row>
            </li>;
          })}
        </ul> : <p className="px-1 py-2 text-sm text-muted-foreground">
          {editing ? t.projectRosterNoOptions : people ? t.projectDetailEmptyPeople : t.projectDetailEmptyAssistants}
        </p>}
      {error && <p role="alert" className="px-1 py-2 text-sm text-destructive">{error}</p>}
    </div>
  </section>;
}
