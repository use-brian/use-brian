"use client";

import { ALIYUN_TOKEN_PLAN, QWEN_CODING_PLAN, type PersonalPlanSelector } from "@use-brian/shared/model-registry";
import { useId, useState, useSyncExternalStore } from "react";
import { ProfileFallbackControls } from "./profile-fallback";
import { Button } from "@/components/ui/button";
import { codingPlanRequest, CodingPlanRequestError } from "@/lib/api/qwen-coding-plan";
import { useT } from "@/lib/i18n/client";
import { evictSurfaceCacheKey, seedSurfaceCache } from "@/lib/surface-cache";
import { settingsModelsCacheKey } from "@/lib/surface-prefetch";
import { getUserInfo, subscribeUserInfo } from "@/lib/user";
import { useCodingPlan } from "@/lib/use-coding-plan";

/** [COMP:app-web/models-settings] Remount the secret input on any viewer or workspace change. */
export function CodingPlanCard({ workspaceId, plan = QWEN_CODING_PLAN.selector, children, onChanged }: {
  workspaceId: string; plan?: PersonalPlanSelector; children?: React.ReactNode; onChanged?: () => Promise<void>;
}) {
  const viewerId = useSyncExternalStore(subscribeUserInfo, () => getUserInfo()?.id ?? null, () => null);
  const { key, data, error, refresh } = useCodingPlan(workspaceId, viewerId, plan);
  const { codingPlan, tokenPlan } = useT().chrome.settingsModal;
  if (!key || !viewerId) return null;
  if (!data && error) {
    const title = plan === ALIYUN_TOKEN_PLAN.selector ? tokenPlan.title : codingPlan.title;
    return <Button variant="outline" onClick={() => void refresh()}>{title}: {codingPlan.retry}</Button>;
  }
  if (!data?.enabled) return null;
  return <Connection key={key} plan={plan} viewerId={viewerId} cacheKey={key} workspaceId={workspaceId} connected={data.connected} onChanged={onChanged}>
    {data.connected && (plan === QWEN_CODING_PLAN.selector && data.candidates ?
      <ProfileFallbackControls label={codingPlan.model} policy={data.fallback} candidates={data.candidates}
        hasDeploymentProvider={data.hasDeploymentProvider} save={async fallback => {
          if (getUserInfo()?.id !== viewerId) throw new CodingPlanRequestError("viewer_changed");
          const next = await codingPlanRequest(workspaceId, viewerId, { fallback }, plan);
          if (getUserInfo()?.id === viewerId) {
            evictSurfaceCacheKey(key);
            seedSurfaceCache(key, next);
          }
        }} /> : children)}
  </Connection>;
}

function Connection({ workspaceId, viewerId, cacheKey, connected, plan, children, onChanged }: { children?: React.ReactNode; onChanged?: () => Promise<void>; workspaceId: string; viewerId: string; cacheKey: string; connected: boolean; plan: PersonalPlanSelector }) {
  const { chrome: { settingsModal: { codingPlan: t, tokenPlan } }, workspaceDetailInline: actions } = useT();
  const beijing = plan === ALIYUN_TOKEN_PLAN.selector;
  const labels = beijing ? tokenPlan : t;
  const inputId = useId();
  const [secret, setSecret] = useState("");
  const [pending, setPending] = useState<"verify" | "disconnect" | null>(null);
  const [failure, setFailure] = useState<CodingPlanRequestError["code"] | "failed" | null>(null);
  const saving = pending !== null;

  async function change(disconnect: boolean) {
    if (saving || getUserInfo()?.id !== viewerId || (!disconnect && !secret.trim())) return;
    const modelsKey = settingsModelsCacheKey(workspaceId);
    setPending(disconnect ? "disconnect" : "verify");
    setFailure(null);
    try {
      // PUT verifies with the selected provider before committing the key.
      const next = await codingPlanRequest(workspaceId, viewerId, disconnect ? "disconnect" : { apiKey: secret.trim() }, plan);
      setSecret("");
      evictSurfaceCacheKey(cacheKey);
      seedSurfaceCache(cacheKey, next);
      if (beijing) { evictSurfaceCacheKey(modelsKey); void onChanged?.(); }
    } catch (error) {
      setFailure(error instanceof CodingPlanRequestError ? error.code : "failed");
    } finally {
      setPending(null);
    }
  }

  return <section className="space-y-3 rounded-xl border border-border/70 p-4" aria-label={labels.title}>
    <div>
      <h3 className="text-sm font-medium">{labels.title}</h3>
      <p className="text-[12px] text-muted-foreground mt-0.5">{beijing ? tokenPlan.description : t.description}</p>
    </div>
    <div role="status" className="rounded-lg bg-muted/30 px-3 py-2 text-[13px]">
      {pending === "verify" ? t.verifying : connected ? <span className="font-medium">{t.connected}</span> : <span className="text-muted-foreground">{t.noKey}</span>}
    </div>
    <form className="space-y-2 pt-1" onSubmit={event => { event.preventDefault(); void change(false); }}>
      <label htmlFor={inputId} className="block text-[12px] font-medium text-muted-foreground">
        {connected ? labels.replace : labels.key}
      </label>
      <input id={inputId} type="password" autoComplete="off" spellCheck={false} placeholder={labels.placeholder}
        className="min-h-11 md:min-h-0 w-full text-[16px] md:text-sm bg-muted/50 border border-border rounded-lg px-3 py-2 outline-none focus-visible:ring-2 focus-visible:ring-ring"
        value={secret} maxLength={2048} disabled={saving} onChange={event => { setSecret(event.target.value); setFailure(null); }} />
      <div className="flex items-center gap-2">
        <button type="submit" disabled={saving || !secret.trim()}
          className="min-h-11 md:min-h-0 text-sm font-medium bg-action text-action-foreground px-4 py-2 rounded-lg hover:bg-action/90 transition-colors disabled:opacity-50">
          {actions.save}
        </button>
        {connected && <button type="button" disabled={saving} onClick={() => void change(true)}
          className="min-h-11 md:min-h-0 text-sm font-medium border border-red-400/30 text-red-400 px-4 py-2 rounded-lg hover:bg-red-400/10 transition-colors disabled:opacity-50">
          {pending === "disconnect" ? actions.purposeSaving : t.disconnect}
        </button>}
      </div>
    </form>
    {!saving && children}
    {failure && <p role="alert" className="text-xs text-destructive">{failure === "failed" ? t.failed : t.errors[failure]}</p>}
    {!beijing && <p className="text-[12px] text-muted-foreground pt-1 leading-relaxed">{t.helper}</p>}
  </section>;
}
