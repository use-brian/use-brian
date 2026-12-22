"use client";

import { ALIYUN_TOKEN_PLAN, QWEN_CODING_PLAN, type PersonalPlanSelector } from "@use-brian/shared/model-registry";
import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { confirmDialog } from "@/components/ui/confirm-dialog";
import { codingPlanRequest } from "@/lib/api/qwen-coding-plan";
import { useT } from "@/lib/i18n/client";
import { evictSurfaceCacheKey, seedSurfaceCache } from "@/lib/surface-cache";
import { getUserInfo, subscribeUserInfo } from "@/lib/user";
import { useCodingPlan } from "@/lib/use-coding-plan";

/** [COMP:app-web/models-settings] Remount the secret input on any viewer or workspace change. */
export function CodingPlanCard({ workspaceId, plan = QWEN_CODING_PLAN.selector }: { workspaceId: string; plan?: PersonalPlanSelector }) {
  const viewerId = useSyncExternalStore(subscribeUserInfo, () => getUserInfo()?.id ?? null, () => null);
  const { key, data, error, refresh } = useCodingPlan(workspaceId, viewerId, plan);
  const { codingPlan, tokenPlan } = useT().chrome.settingsModal;
  if (!key || !viewerId) return null;
  if (!data && error) {
    const title = plan === ALIYUN_TOKEN_PLAN.selector ? tokenPlan.title : codingPlan.title;
    return <Button variant="outline" onClick={() => void refresh()}>{title}: {codingPlan.retry}</Button>;
  }
  if (!data?.enabled) return null;
  return <Connection key={key} plan={plan} viewerId={viewerId} cacheKey={key} workspaceId={workspaceId} connected={data.connected} />;
}

function Connection({ workspaceId, viewerId, cacheKey, connected, plan }: { workspaceId: string; viewerId: string; cacheKey: string; connected: boolean; plan: PersonalPlanSelector }) {
  const { chrome: { settingsModal: { codingPlan: t, tokenPlan } }, workspaceDetailInline: actions } = useT();
  const beijing = plan === ALIYUN_TOKEN_PLAN.selector;
  const labels = beijing ? tokenPlan : t;
  const inputId = useId();
  const [secret, setSecret] = useState("");
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const confirmation = useRef<AbortController | null>(null);
  useEffect(() => () => confirmation.current?.abort(), []);

  async function change(disconnect: boolean) {
    if (saving || getUserInfo()?.id !== viewerId || (!disconnect && !secret.trim())) return;
    setSaving(true);
    setFailed(false);
    try {
      // Confirmation is local. No credential leaves the field before approval.
      if (beijing && !disconnect) {
        const controller = new AbortController();
        confirmation.current = controller;
        const allowed = await confirmDialog({ title: tokenPlan.title, description: tokenPlan.warning,
          confirmLabel: tokenPlan.authorize, cancelLabel: actions.cancel, signal: controller.signal });
        if (!allowed || controller.signal.aborted || getUserInfo()?.id !== viewerId) return;
      }
      const next = await codingPlanRequest(workspaceId, viewerId, disconnect ? "disconnect" : { apiKey: secret.trim() }, plan);
      setSecret("");
      evictSurfaceCacheKey(cacheKey);
      seedSurfaceCache(cacheKey, next);
    } catch {
      setFailed(true);
    } finally {
      confirmation.current = null;
      setSaving(false);
    }
  }

  return <section className="space-y-3 rounded-xl border border-border/70 p-4" aria-label={labels.title}>
    <div>
      <h3 className="text-sm font-medium">{labels.title}</h3>
      <p className="text-[12px] text-muted-foreground mt-0.5">{t.description}</p>
    </div>
    <div role="status" className="rounded-lg bg-muted/30 px-3 py-2 text-[13px]">
      {connected ? <span className="font-medium">{t.connected}</span> : <span className="text-muted-foreground">{t.noKey}</span>}
    </div>
    <form className="space-y-2 pt-1" onSubmit={event => { event.preventDefault(); void change(false); }}>
      <label htmlFor={inputId} className="block text-[12px] font-medium text-muted-foreground">
        {connected ? labels.replace : labels.key}
      </label>
      <input id={inputId} type="password" autoComplete="off" spellCheck={false} placeholder={labels.placeholder}
        className="min-h-11 md:min-h-0 w-full text-[16px] md:text-sm bg-muted/50 border border-border rounded-lg px-3 py-2 outline-none focus-visible:ring-2 focus-visible:ring-ring"
        value={secret} maxLength={2048} disabled={saving} onChange={event => { setSecret(event.target.value); setFailed(false); }} />
      <div className="flex items-center gap-2">
        <button type="submit" disabled={saving || !secret.trim()}
          className="min-h-11 md:min-h-0 text-sm font-medium bg-action text-action-foreground px-4 py-2 rounded-lg hover:bg-action/90 transition-colors disabled:opacity-50">
          {saving ? actions.purposeSaving : actions.save}
        </button>
        {connected && <button type="button" disabled={saving} onClick={() => void change(true)}
          className="min-h-11 md:min-h-0 text-sm font-medium border border-red-400/30 text-red-400 px-4 py-2 rounded-lg hover:bg-red-400/10 transition-colors disabled:opacity-50">
          {t.disconnect}
        </button>}
      </div>
    </form>
    {failed && <p role="alert" className="text-xs text-destructive">{t.failed}</p>}
    <p className="text-[12px] text-muted-foreground pt-1 leading-relaxed">{t.helper}</p>
  </section>;
}
