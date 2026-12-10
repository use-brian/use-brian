"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { DepartmentRequestError, fetchPersonHomeDepartment, setHomeDepartment } from "@/lib/api/departments";
import { useT } from "@/lib/i18n/client";
import { invalidateSurfaceCache, useCachedResource } from "@/lib/surface-cache";
import { personHomeDepartmentCacheKey } from "@/lib/surface-prefetch";
import { useWorkspaceMemberDirectory } from "@/lib/use-workspace-directory";
import { useWorkspaceContext } from "@/lib/workspace-context";
import { useDepartmentSignals } from "./department-access-panel";

const general = "__general__";

/** The owner's view of the selected person's current home and eligible departments. */
export function PersonHomeDepartment({ personId }: { personId: string }) {
  const { workspaceId, me } = useWorkspaceContext();
  const { homeDepartment: t, workspaceAccess, departmentAccess } = useT();
  const cacheKey = personHomeDepartmentCacheKey(workspaceId, me.id, personId);
  const resource = useCachedResource(cacheKey, () => fetchPersonHomeDepartment(workspaceId, personId));
  useDepartmentSignals(workspaceId, me.id, resource.refresh);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const data = resource.data;

  async function change(value: string | null) {
    if (!data || !value || saving) return;
    const departmentId = value === general ? null : value;
    if (departmentId === data.departmentId) return;
    setSaving(true);
    setError(null);
    try {
      await setHomeDepartment(workspaceId, { kind: "user", id: personId }, departmentId);
    } catch (cause) {
      setError(cause instanceof DepartmentRequestError && cause.code === "department_home_requires_edge"
        ? t.requiresMember : departmentAccess.errorGeneric);
    } finally {
      // Discard any read that began before the command finished.
      invalidateSurfaceCache(cacheKey);
      setSaving(false);
    }
  }

  return <section className="space-y-2">
    <h3 className="text-sm font-medium">{t.title}</h3>
    {resource.error !== undefined ? <div role="alert" className="space-y-1">
      <p className="text-sm">{workspaceAccess.loadError}</p>
      <Button variant="outline" size="sm" onClick={() => void resource.refresh()}>{workspaceAccess.reload}</Button>
    </div> : data ? <Select value={data.departmentId ?? general} onValueChange={change} disabled={saving}>
      <SelectTrigger aria-label={t.title} className="w-full max-md:min-h-11 sm:max-w-xs">
        <SelectValue>{data.departmentName ?? t.none}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={general}>{t.none}</SelectItem>
        {data.departments.map(d => <SelectItem key={d.departmentId} value={d.departmentId}>{d.name}</SelectItem>)}
      </SelectContent>
    </Select> : <div aria-hidden className="h-9 animate-pulse rounded-md bg-muted sm:max-w-xs" />}
    {data && data.departments.length === 0 && <p className="text-sm text-muted-foreground">{t.noEligibleDepartments}</p>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
  </section>;
}

/** Choose whose home to edit from the existing workspace directory. */
export function HomeDepartmentMemberPicker() {
  const { workspaceId, me } = useWorkspaceContext();
  const { homeDepartment: t, organization, workspaceAccess } = useT();
  const directory = useWorkspaceMemberDirectory(workspaceId);
  const [personId, setPersonId] = useState("");
  const people = (directory.data?.members ?? [])
    .filter(person => person.userId !== me.id)
    .map(person => ({ value: person.userId, label: person.name || person.email || organization.unnamedPerson }));
  const selected = people.some(person => person.value === personId) ? personId : "";

  return (
    <div className="space-y-2">
      <SearchableSelect value={selected} onValueChange={setPersonId} items={people}
        aria-label={t.pickMember} placeholder={t.pickMember} searchPlaceholder={organization.searchPeople}
        emptyMessage={organization.noPeopleMatch} disabled={!directory.data}
        className="w-full max-md:min-h-11 sm:max-w-xs" />
      {directory.error !== undefined && <Button type="button" variant="outline" size="sm" onClick={() => void directory.refresh()}>
        {workspaceAccess.reload}
      </Button>}
      {selected && <PersonHomeDepartment key={selected} personId={selected} />}
    </div>
  );
}
