"use client";

import { Skeleton } from "@/components/skeleton";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { APP_ICON } from "@/components/doc/operator-app-bar";
import { useEffect, useId, useState } from "react";
import { ChevronDown } from "lucide-react";
import { HOME_APP_TOOL_CONFIG, homeAppToolSetCapability, type HomeAppToolId } from "@use-brian/shared";
import { authFetch } from "@/lib/auth-fetch";
import { useT } from "@/lib/i18n/client";
import { publicRuntimeConfig } from "@/lib/runtime-public-config";

const API_URL = publicRuntimeConfig().apiUrl ?? "http://localhost:4000";
const APP_LIST = "divide-y divide-border overflow-hidden rounded-xl border border-border bg-card";

type Grant = { capability: string; enabled: boolean };

/** Per-assistant app and set grants. Writes settle before changing saved state.
 * [COMP:app-web/home-app-tool-settings]
 */
export function HomeAppToolSettings({ assistantId }: { assistantId: string }) {
  const t = useT().assistant.toolsTab.homeApps;
  const panelId = useId();
  const [grants, setGrants] = useState<Grant[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const [openApp, setOpenApp] = useState<HomeAppToolId | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setGrants(null);
    setLoadError(false);
    authFetch(`${API_URL}/api/assistants/${assistantId}/primitive-grants`, { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error("load failed");
        const data = await res.json() as { grants: Grant[] };
        if (!Array.isArray(data.grants)) throw new Error("invalid grants");
        if (!controller.signal.aborted) setGrants(data.grants);
      })
      .catch(() => { if (!controller.signal.aborted) setLoadError(true); });
    return () => controller.abort();
  }, [assistantId, retry]);

  async function toggle(capability: string, enabled: boolean) {
    if (pending) return;
    setPending(capability);
    setSaveError(null);
    try {
      const res = await authFetch(`${API_URL}/api/assistants/${assistantId}/primitive-grants/${encodeURIComponent(capability)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled }),
      });
      if (!res.ok) throw new Error("save failed");
      const saved = await res.json() as Grant;
      if (saved.capability !== capability || typeof saved.enabled !== "boolean") throw new Error("invalid grant");
      setGrants((prev) => prev?.map((grant) => grant.capability === capability ? saved : grant) ?? null);
    } catch {
      setSaveError(capability);
    } finally {
      setPending(null);
    }
  }

  function renderSwitch(capability: string, label: string, disabled = false) {
    const grant = grants?.find((item) => item.capability === capability);
    return (
      <Switch
        nativeButton
        render={<button type="button" />}
        aria-label={label}
        aria-busy={pending === capability || undefined}
        checked={grant?.enabled ?? false}
        disabled={disabled || !grant}
        readOnly={pending !== null}
        onCheckedChange={(checked) => void toggle(capability, checked)}
        className="data-[disabled]:data-[checked]:bg-muted-foreground/50 aria-busy:opacity-60"
      />
    );
  }

  return (
    <section aria-label={t.title} className="max-w-2xl space-y-4">
      <p className="text-sm leading-relaxed text-muted-foreground">{t.desc}</p>
      {loadError ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3">
          <p role="alert" className="text-sm text-destructive">{t.load}</p>
          <Button type="button" variant="outline" onClick={() => setRetry((current) => current + 1)}>{t.retry}</Button>
        </div>
      ) : !grants ? (
        <div role="status" aria-label={t.loading} className={APP_LIST}>
          {HOME_APP_TOOL_CONFIG.map((app) => (
            <div key={app.id} className="flex min-h-14 items-center justify-between gap-4 px-4">
              <Skeleton className="h-4 w-24" />
              <Skeleton className="h-5 w-9 rounded-full" />
            </div>
          ))}
        </div>
      ) : (
        <ul className={APP_LIST}>
          {HOME_APP_TOOL_CONFIG.map((app) => {
            const Icon = APP_ICON[app.id];
            const grant = grants.find((item) => item.capability === app.capability);
            const appOn = grant?.enabled ?? false;
            const expanded = openApp === app.id;
            const sets = app.toolSets.map((id) => ({ id, capability: homeAppToolSetCapability(app.id, id) }));
            const activeSets = sets.filter((set) => grants.some((item) => item.capability === set.capability && item.enabled));
            const summary = appOn && !expanded && (activeSets.map((set) => t[set.id]).join(" · ") || t.noToolSets);
            const error = saveError === app.capability || sets.some((set) => set.capability === saveError);
            const rowId = `${panelId}-${app.id}`;
            const detailsId = `${rowId}-details`;

            return (
              <li key={app.id}>
                <div className="flex items-center gap-3 pr-4">
                  <button
                    type="button"
                    aria-labelledby={rowId}
                    aria-describedby={summary ? `${rowId}-summary` : undefined}
                    aria-controls={detailsId}
                    aria-expanded={expanded}
                    onClick={() => setOpenApp((current) => current === app.id ? null : app.id)}
                    className="group flex min-h-14 min-w-0 flex-1 items-center gap-3 py-2 pl-4 text-start text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    <Icon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.75} />
                    <span id={rowId} className="min-w-0 flex-1 break-words font-medium text-card-foreground">{t[app.id]}</span>
                    {summary && <span id={`${rowId}-summary`} className="max-w-[45%] break-words text-end text-xs text-muted-foreground">{summary}</span>}
                    <ChevronDown aria-hidden="true" className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:text-foreground group-aria-expanded:rotate-180 motion-reduce:transition-none" />
                  </button>
                  {renderSwitch(app.capability, t[app.id])}
                </div>
                <div id={detailsId} hidden={!expanded} className="border-t border-border/70 bg-muted/30 py-1 pr-4 pl-11">
                  {expanded && (
                    <div role="group" aria-labelledby={rowId}>
                      {sets.map((set) => (
                        <div key={set.id} className="flex items-center justify-between gap-3 py-1.5">
                          <span className="text-sm text-muted-foreground">{t[set.id]}</span>
                          {renderSwitch(set.capability, `${t[app.id]}: ${t[set.id]}`, !appOn)}
                        </div>
                      ))}
                      {grant && !appOn && <p className="pb-2 text-xs text-muted-foreground">{t.disabled}</p>}
                    </div>
                  )}
                </div>
                {error && <p role="alert" className="px-4 pb-3 text-xs text-destructive">{t.save}</p>}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
