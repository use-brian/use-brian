import { ProjectRosterSection } from "@/components/projects/project-roster-section";
import { Skeleton } from "@/components/skeleton";
import { Button } from "@/components/ui/button";
import { getDepartmentProjectRoster, setDepartmentProjectMember, type DepartmentProjectRoster } from "@/lib/api/context-scopes";
import { useT } from "@/lib/i18n/client";
import { useLeasedResource } from "@/lib/offline/surface-content-cache";
import { departmentProjectRosterCacheKey } from "@/lib/surface-prefetch";

const toEntry = ({ userId, name }: DepartmentProjectRoster["members"][number]) => ({ id: userId, name: name ?? userId });

/** Roster for migrated Projects. The endpoint, not the workspace role, grants management. [COMP:app-web/project-detail] */
export function DepartmentProjectRosterPanel({ workspaceId, projectId }: { workspaceId: string; projectId: string }) {
  const t = useT().contextScope;
  const { data, loading, refresh } = useLeasedResource(departmentProjectRosterCacheKey(workspaceId, projectId),
    () => getDepartmentProjectRoster(workspaceId, projectId));

  async function assign(userId: string, enabled: boolean) {
    if (!data?.canManage) return;
    try {
      await setDepartmentProjectMember(workspaceId, projectId, userId, enabled);
    } catch {
      void refresh();
      throw new Error(t.updateFailed);
    }
    const confirmed = (roster: DepartmentProjectRoster | undefined) =>
      roster && roster.members.some(member => member.userId === userId) === enabled;
    // The first refresh may join a roster read that started before the write.
    if (!confirmed(await refresh()) && !confirmed(await refresh())) throw new Error(t.projectRosterReadFailed);
  }

  if (loading) return <Skeleton aria-busy="true" className="h-28 w-full rounded-xl" />;
  return <div className="rounded-xl border border-border bg-card">
    {data ? <ProjectRosterSection kind="people" assigned={data.members.map(toEntry)}
      candidates={data.canManage ? data.eligible.map(toEntry) : []} canAdd={data.canManage}
      onAssign={data.canManage ? assign : undefined} onRetry={() => void refresh()} /> :
      <div role="alert" className="flex flex-wrap items-center gap-2 px-4 py-2 text-sm text-muted-foreground">
        {t.loadFailed}<Button variant="outline" size="sm" onClick={() => void refresh()}>{t.retryProjects}</Button>
      </div>}
  </div>;
}
