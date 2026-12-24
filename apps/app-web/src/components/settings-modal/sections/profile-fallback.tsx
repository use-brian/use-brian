"use client";

import { useState } from "react";
import { confirmDialog } from "@/components/ui/confirm-dialog";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { Switch } from "@/components/ui/switch";
import type { ProfileFallback } from "@/lib/api/custom-llm-endpoints";
import { useT } from "@/lib/i18n/client";

export function ProfileFallbackControls({ label, policy, candidates, hasDeploymentProvider, save, disabled }: {
  label: string;
  policy?: ProfileFallback;
  candidates: { id: string; name: string }[];
  hasDeploymentProvider?: boolean;
  save: (policy: ProfileFallback) => Promise<void>;
  disabled?: boolean;
}) {
  const t = useT().chrome.settingsModal.models;
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const fallbackProfileId = policy?.fallbackProfileId ?? null;
  const useDeployment = hasDeploymentProvider === true && !!policy?.useDeployment;
  async function change(next: ProfileFallback, enabling: boolean) {
    if (saving || disabled) return;
    setSaving(true);
    setFailed(false);
    try {
      if (enabling && !await confirmDialog({ title: t.fallbackModel, description: t.fallbackConsent, confirmLabel: t.fallbackEnable })) return;
      await save(next);
    } catch { setFailed(true); } finally { setSaving(false); }
  }
  return <div className="space-y-2 text-xs">
    <div className="font-medium">{t.fallbackModel}</div>
    <SearchableSelect aria-label={`${t.fallbackModel}: ${label}`} className="min-h-11 w-full md:min-h-8"
      value={fallbackProfileId ?? "off"} placeholder={t.fallbackUnavailable}
      disabled={disabled || saving || (!candidates.length && !fallbackProfileId)}
      items={[{ value: "off", label: t.fallbackOff }, ...candidates.map(c => ({ value: c.id, label: c.name }))]}
      onValueChange={id => void change({ fallbackProfileId: id === "off" ? null : id, useDeployment }, id !== "off")} />
    {(!candidates.length || (fallbackProfileId && !candidates.some(c => c.id === fallbackProfileId))) &&
      <p className="text-muted-foreground">{t.fallbackUnavailable}</p>}
    {hasDeploymentProvider === true && <label className="flex min-h-11 items-center justify-between gap-3 md:min-h-8">
      <span>{t.deploymentFallback}<span className="block text-muted-foreground">{t.deploymentFallbackHint}</span></span>
      <Switch aria-label={`${t.deploymentFallback}: ${label}`} checked={useDeployment} disabled={saving || disabled}
        onCheckedChange={enabled => void change({ fallbackProfileId, useDeployment: enabled }, enabled)} />
    </label>}
    {failed && <p role="alert" className="text-destructive">{t.saveError}</p>}
  </div>;
}
