"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { DepartmentRequestError, fetchPersonHomeDepartment, setHomeDepartment } from "@/lib/api/departments";
import { useT } from "@/lib/i18n/client";
import { invalidateSurfaceCache, useCachedResource } from "@/lib/surface-cache";
import { personHomeDepartmentCacheKey } from "@/lib/surface-prefetch";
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
      <SelectTrigger aria-label={t.title} className="w-full sm:max-w-xs">
        <SelectValue>{data.departmentName ?? t.none}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={general}>{t.none}</SelectItem>
        {data.departments.map(d => <SelectItem key={d.departmentId} value={d.departmentId}>{d.name}</SelectItem>)}
      </SelectContent>
    </Select> : <div aria-hidden className="h-9 animate-pulse rounded-md bg-muted sm:max-w-xs" />}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
  </section>;
}
