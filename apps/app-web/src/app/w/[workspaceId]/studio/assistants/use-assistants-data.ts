"use client";

/**
 * Studio -> Assistants data layer (instant-navigation contract N1 / N2 / N3).
 *
 * The rail reads `assistantsCacheKey(workspaceId)` - the same slot Studio ->
 * Channels reads for its attach picker - through `useCachedResource`, so a
 * revisit paints the rows on the first frame. The spine map already marks
 * `assistants:<wid>` stale on `ASSISTANT_REFRESH_EVENT`, so the page carries
 * no refetch listener of its own.
 *
 * [COMP:app-web/studio-lists-cache]
 */

import { useCallback } from "react";
import { listAssistants, type StudioAssistantSummary } from "@/lib/api/studio";
import { mutateSurfaceCache } from "@/lib/surface-cache";
import { assistantsCacheKey } from "@/lib/surface-prefetch";
import { useLeasedResource } from "@/lib/offline/surface-content-cache";

export function useAssistantsData(workspaceId: string | null) {
  const key = workspaceId ? assistantsCacheKey(workspaceId) : null;
  const res = useLeasedResource<StudioAssistantSummary[]>(key, () =>
    listAssistants(workspaceId as string),
  );

  const update = useCallback(
    (updater: (prev: StudioAssistantSummary[]) => StudioAssistantSummary[]) => {
      mutateSurfaceCache<StudioAssistantSummary[]>(key, updater);
    },
    [key],
  );

  return {
    /** null until the first list lands (cold) - the skeleton state. */
    assistants: res.data ?? null,
    loading: res.loading,
    revalidating: res.revalidating,
    error: res.error,
    refresh: res.refresh,
    update,
  };
}
