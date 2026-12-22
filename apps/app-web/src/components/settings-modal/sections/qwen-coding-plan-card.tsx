"use client";

import { ALIYUN_TOKEN_PLAN, QWEN_CODING_PLAN, type PersonalPlanSelector } from "@use-brian/shared/model-registry";
import { useState, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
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
  const beijing = plan === ALIYUN_TOKEN_PLAN.selector;
  if (!key || !viewerId) return null;
  return <>
    {data?.enabled ? <Connection key={key} plan={plan} viewerId={viewerId} cacheKey={key} workspaceId={workspaceId} connected={data.connected} />
      : !data && error ? <Button variant="outline" onClick={() => void refresh()}>{beijing ? tokenPlan.title : codingPlan.title}: {codingPlan.retry}</Button> : null}
    {beijing && <TokenPlanPrices />}
  </>;
}

// Published personal allowances, not inference costs. Never feed these into
// the PAYG registry or workspace credit accounting.
const monthly = [
  ["Lite", 39, 20000, "19.50"], ["Essential", 79, 45000, "39.50"],
  ["Standard", 139, 80000, null], ["Pro", 312, 200000, null],
] as const;
function TokenPlanPrices() {
  const t = useT().chrome.settingsModal.tokenPlan;
  const introductory = Date.now() < Date.parse("2027-01-01T00:00:00+08:00");
  return <details className="rounded-xl border border-border/70 px-4 text-xs leading-relaxed">
    <summary className="cursor-pointer py-3 font-medium">{t.title} · {t.pricing}</summary>
    <dl className="space-y-1 tabular-nums">
      {monthly.map(([name, price, credits, promo]) => <div key={name} className="flex flex-wrap justify-between gap-x-2">
        <dt>{name}</dt><dd>¥{price}{introductory && promo && ` (¥${promo}*)`} · {credits.toLocaleString("en-US")} Credits</dd>
      </div>)}
    </dl>
    {introductory && <p className="mt-2">* {t.promo}</p>}
    <p className="mt-2 text-muted-foreground">{t.terms}</p>
    <a className="inline-flex min-h-11 items-center underline" target="_blank" rel="noopener noreferrer" href="https://bailian.console.aliyun.com/cn-beijing/subscription/overview">{t.link}</a>
  </details>;
}

function Connection({ workspaceId, viewerId, cacheKey, connected, plan }: { workspaceId: string; viewerId: string; cacheKey: string; connected: boolean; plan: PersonalPlanSelector }) {
  const { codingPlan: t, tokenPlan } = useT().chrome.settingsModal;
  const beijing = plan === ALIYUN_TOKEN_PLAN.selector;
  const labels = beijing ? tokenPlan : t;
  const [secret, setSecret] = useState("");
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  async function change(disconnect: boolean) {
    if (saving || getUserInfo()?.id !== viewerId) return;
    setSaving(true);
    setFailed(false);
    try {
      const next = await codingPlanRequest(workspaceId, viewerId, disconnect ? "disconnect" : { apiKey: secret.trim() }, plan);
      setSecret("");
      // Drop older in-flight status reads before publishing the committed state.
      evictSurfaceCacheKey(cacheKey);
      seedSurfaceCache(cacheKey, next);
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }
  return <section className="space-y-3 rounded-xl border border-border/70 p-4" aria-label={labels.title}>
    <div className="flex flex-wrap items-center gap-2 text-[13px] font-medium">
      {labels.title}{connected && <span className="text-emerald-600">{t.connected}</span>}
    </div>
    {beijing && <p className="text-xs font-medium leading-relaxed">{tokenPlan.warning}</p>}
    <p className="text-xs leading-relaxed text-muted-foreground">{t.description}</p>
    <div className="flex flex-wrap items-center gap-2">
      <input type="password" autoComplete="off" spellCheck={false} aria-label={labels.key} placeholder={labels.key}
        className="h-11 min-w-0 flex-auto rounded-md border bg-background px-3 text-base md:h-9 md:text-sm"
        value={secret} maxLength={2048} disabled={saving} onChange={(e) => setSecret(e.target.value)} />
      <Button className="min-h-11 md:min-h-9" disabled={saving || !secret.trim()} onClick={() => void change(false)}>
        {connected ? t.replace : t.connect}
      </Button>
      {connected && <Button className="min-h-11 md:min-h-9" variant="outline" disabled={saving} onClick={() => void change(true)}>{t.disconnect}</Button>}
    </div>
    {failed && <p role="alert" className="text-xs text-destructive">{t.failed}</p>}
  </section>;
}
