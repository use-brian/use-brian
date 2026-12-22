import { QWEN_CODING_PLAN, type PersonalPlanSelector } from "@use-brian/shared/model-registry";
import { useEffect } from "react";
import { codingPlanRequest } from "@/lib/api/qwen-coding-plan";
import { deploymentCapabilities } from "@/lib/edition";
import { useCachedResource } from "@/lib/surface-cache";
import { codingPlanCacheKey } from "@/lib/surface-prefetch";

export function useCodingPlan(workspaceId: string, viewerId: string | null, plan: PersonalPlanSelector = QWEN_CODING_PLAN.selector) {
  const key = workspaceId && viewerId && deploymentCapabilities().selfManagedProviders
    ? codingPlanCacheKey(workspaceId, viewerId, plan) : null;
  const state = useCachedResource(key, () => codingPlanRequest(workspaceId, viewerId!, "status", plan));
  const { refresh } = state;
  useEffect(() => {
    if (!key) return;
    const recheck = () => void refresh();
    window.addEventListener("online", recheck);
    return () => window.removeEventListener("online", recheck);
  }, [key, refresh]);
  return { ...state, key };
}
