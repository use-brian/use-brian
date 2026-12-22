"use client";

/**
 * Workspace Models section (model-registry.md L15, §4.4). The page is split
 * by user intent: Routing shows the four runtime tier assignments, Providers
 * owns OAuth/API/custom connections and their verified profiles, and Advanced
 * contains picker preferences and metered profiles. Creation forms stay
 * collapsed until explicitly requested.
 *
 * The two kinds of defaults remain deliberately separate. Custom tier
 * assignments change what serves a Brian tier at runtime; model-menu defaults
 * only pin or highlight choices in the member picker.
 *
 * [COMP:app-web/models-settings]
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { Gauge, Layers3, Pencil, Plus, Trash2 } from "lucide-react";
import { useT } from "@/lib/i18n/client";
import { useWorkspaceContext } from "@/lib/workspace-context";
import { deploymentCapabilities } from "@/lib/edition";
import { useCachedResource } from "@/lib/surface-cache";
import { settingsModelsCacheKey } from "@/lib/surface-prefetch";
import { confirmDialog } from "@/components/ui/confirm-dialog";
import { promptDialog } from "@/components/ui/prompt-dialog";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/skeleton";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
} from "@/components/ui/select";
import {
  SearchableSelect,
  type SearchableSelectItem,
} from "@/components/ui/searchable-select";
import {
  clearWorkspaceModelDefault,
  clearWorkspaceModelRoute,
  createMeteredProfile,
  deleteMeteredProfile,
  fetchMeteredEstimate,
  fetchModelMenu,
  setWorkspaceModelDefault,
  setWorkspaceDecisionRouting,
  setWorkspaceModelRoute,
  updateMeteredProfile,
  type MenuModel,
  type MeteredEstimate,
  type MeteredProfile,
  type ModelMenu,
  type WorkspaceModelDefault,
  type WorkspaceModelRoute,
} from "@/lib/api/models";
import {
  createCustomLlmProfile,
  deleteCustomLlmProfile,
  getCustomLlmConfiguration,
  updateCustomLlmProfile,
  setProfileFallback,
  type CustomLlmEndpoint,
  type CustomLlmProfile,
  type CustomLlmTier,
  type CustomLlmTierDefault,
} from "@/lib/api/custom-llm-endpoints";
import { CustomLlmEndpointsBlock } from "./custom-llm-endpoints-block";
import { WorkspaceLlmKeyBlock } from "./llm-key-block";
import { CodexProviderCard } from "./codex-provider-card";
import { ProfileFallbackControls } from "./profile-fallback";
import { CodingPlanCard } from "./qwen-coding-plan-card";

const DEFAULTABLE_CLASSES: WorkspaceModelDefault["modelClass"][] = ["standard-pro", "max", "research"];
const CUSTOM_TIERS: CustomLlmTier[] = ["standard", "pro", "max", "research"];
type ModelsView = "routing" | "providers" | "advanced";
type CustomProfileDraft = {
  endpointId: string;
  profileId: string;
  name: string;
  modelId: string;
  contextWindow: number;
  maxOutputTokens: number;
};

/** Everything the section paints, fetched as one cached unit. */
type ModelsBundle = {
  menu: ModelMenu;
  custom: Awaited<ReturnType<typeof getCustomLlmConfiguration>>;
  estimates: Record<string, MeteredEstimate | null>;
};

/** Menu + custom configuration in parallel; metered estimates (which need the menu's profiles) after. */
async function fetchModelsBundle(workspaceId: string): Promise<ModelsBundle> {
  const [menu, custom] = await Promise.all([
    fetchModelMenu(workspaceId),
    getCustomLlmConfiguration(workspaceId),
  ]);
  let estimates: Record<string, MeteredEstimate | null> = {};
  if (menu.meteredBillingAvailable) {
    const pairs = await Promise.all(
      menu.profiles.map(async (p) => [p.id, await fetchMeteredEstimate(workspaceId, p.modelAlias, p.toolRounds).catch(() => null)] as const),
    );
    estimates = Object.fromEntries(pairs);
  }
  return { menu, custom, estimates };
}

const EMPTY_LIST: never[] = [];
const EMPTY_CLASSES: Record<string, MenuModel[]> = {};
const EMPTY_ESTIMATES: Record<string, MeteredEstimate | null> = {};

/** Cold-open placeholder: the card geometry of the view about to paint (N4). */
function ModelsViewSkeleton({ cards, columns = false }: { cards: number; columns?: boolean }) {
  return (
    <div aria-busy="true" data-testid="models-skeleton" className={columns ? "grid gap-3 sm:grid-cols-2" : "space-y-4"}>
      {Array.from({ length: cards }).map((_, i) => (
        <div key={i} className="space-y-2 rounded-xl border border-border/70 p-3">
          <Skeleton className="h-3.5 w-24" />
          <Skeleton className="h-8 w-full rounded-md" />
        </div>
      ))}
    </div>
  );
}

export function ModelsSection() {
  const t = useT().chrome.settingsModal.models;
  const { workspaceId } = useWorkspaceContext();
  const [error, setError] = useState<string | null>(null);
  // Paints from the surface cache (instant-navigation contract N1): reopening
  // the section renders the last-known routes, providers and profiles on its
  // first frame and revalidates behind them; only a cold open shows the
  // skeleton. No spine primitive names a model route, so every mutation
  // below awaits `refresh()` (the authoritative reload into the same key). A
  // cold failure renders the empty states, as before.
  const bundle = useCachedResource<ModelsBundle>(
    workspaceId ? settingsModelsCacheKey(workspaceId) : null,
    () => fetchModelsBundle(workspaceId),
  );
  const { refresh } = bundle;
  const menu = bundle.data?.menu;
  const loading = bundle.loading;
  const menuClasses = menu?.classes ?? EMPTY_CLASSES;
  const models: MenuModel[] = menuClasses["metered"] ?? EMPTY_LIST;
  const defaults: WorkspaceModelDefault[] = menu?.defaults ?? EMPTY_LIST;
  const profiles: MeteredProfile[] = menu?.profiles ?? EMPTY_LIST;
  const billingAvailable = menu?.meteredBillingAvailable ?? false;
  const estimates = bundle.data?.estimates ?? EMPTY_ESTIMATES;
  const customEndpoints: CustomLlmEndpoint[] = bundle.data?.custom.endpoints ?? EMPTY_LIST;
  const customTierDefaults: CustomLlmTierDefault[] = bundle.data?.custom.tierDefaults ?? EMPTY_LIST;
  const modelRoutes: WorkspaceModelRoute[] = menu?.modelRoutes ?? EMPTY_LIST;
  const decisionRouting = menu?.decisionRouting;
  const selectedDecisionModel = decisionRouting?.models.find(
    (model) => model.alias === decisionRouting.modelAlias,
  );
  const selectedHybridOperationCount = selectedDecisionModel?.hybridOperations.length ?? 0;
  const decisionRouteValue = decisionRouting?.mode !== "llm_only" && decisionRouting?.modelAlias
    ? decisionRouting.mode === "shadow"
      ? `shadow:${decisionRouting.shadowSampleRate === 1 ? 1 : 0.1}:${decisionRouting.modelAlias}`
      : `${decisionRouting.mode}:${decisionRouting.modelAlias}`
    : "llm_only";
  // Create form state.
  const [newModel, setNewModel] = useState<string>("");
  const [newName, setNewName] = useState("");
  const [newRounds, setNewRounds] = useState(100);
  const [newCustomEndpointId, setNewCustomEndpointId] = useState("");
  const [newCustomName, setNewCustomName] = useState("");
  const [newCustomModelId, setNewCustomModelId] = useState("");
  const [newCustomContextWindow, setNewCustomContextWindow] = useState(32768);
  const [newCustomMaxOutput, setNewCustomMaxOutput] = useState(4096);
  const [customSaving, setCustomSaving] = useState(false);
  const [editingCustomProfile, setEditingCustomProfile] = useState<CustomProfileDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [decisionSaving, setDecisionSaving] = useState(false);
  const [activeView, setActiveView] = useState<ModelsView>("routing");
  const [showCustomCreate, setShowCustomCreate] = useState(false);
  const [showMeteredCreate, setShowMeteredCreate] = useState(false);

  const reload = useCallback(async () => {
    if (!workspaceId) return;
    await refresh();
  }, [refresh, workspaceId]);

  useEffect(() => {
    if (!newCustomEndpointId && customEndpoints[0]) setNewCustomEndpointId(customEndpoints[0].id);
  }, [customEndpoints, newCustomEndpointId]);

  const clampRounds = (n: number) => Math.min(200, Math.max(10, Math.round(n) || 10));

  // Alias -> human product name, from the served menu (registry displayName).
  // Profiles store aliases; every label a user reads prefers the real name.
  const displayNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const list of Object.values(menuClasses)) for (const m of list) map.set(m.alias, m.displayName);
    return map;
  }, [menuClasses]);
  const nameFor = useCallback((alias: string) => displayNames.get(alias) ?? alias, [displayNames]);

  const customProfiles = useMemo(
    () => customEndpoints.flatMap((endpoint) =>
      endpoint.profiles.map((profile) => ({ endpoint, profile }))),
    [customEndpoints],
  );

  const customProfileLabel = useCallback((endpoint: CustomLlmEndpoint, profile: CustomLlmProfile) =>
    `${endpoint.name} / ${profile.name === endpoint.name ? profile.modelId : profile.name}`,
  []);

  const onCreate = useCallback(async () => {
    if (!workspaceId || !newModel || !newName.trim()) return;
    setSaving(true);
    try {
      await createMeteredProfile(workspaceId, {
        name: newName.trim(),
        modelAlias: newModel,
        toolRounds: clampRounds(newRounds),
      });
      setNewName("");
      setShowMeteredCreate(false);
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : t.saveError);
    } finally {
      setSaving(false);
    }
  }, [workspaceId, newModel, newName, newRounds, reload, t]);

  const onCreateCustomProfile = useCallback(async () => {
    if (!workspaceId || !newCustomEndpointId || !newCustomName.trim() || !newCustomModelId.trim()) return;
    setCustomSaving(true);
    setError(null);
    try {
      await createCustomLlmProfile(workspaceId, newCustomEndpointId, {
        name: newCustomName.trim(),
        modelId: newCustomModelId.trim(),
        contextWindow: newCustomContextWindow,
        maxOutputTokens: newCustomMaxOutput,
      });
      setNewCustomName("");
      setNewCustomModelId("");
      setShowCustomCreate(false);
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : t.saveError);
    } finally {
      setCustomSaving(false);
    }
  }, [workspaceId, newCustomEndpointId, newCustomName, newCustomModelId, newCustomContextWindow, newCustomMaxOutput, reload, t]);

  const startCustomProfileEdit = useCallback((endpoint: CustomLlmEndpoint, profile: CustomLlmProfile) => {
    setShowCustomCreate(false);
    setError(null);
    setEditingCustomProfile((current) => current?.profileId === profile.id ? null : {
      endpointId: endpoint.id,
      profileId: profile.id,
      name: profile.name,
      modelId: profile.modelId,
      contextWindow: profile.contextWindow,
      maxOutputTokens: profile.maxOutputTokens,
    });
  }, []);

  const onUpdateCustomProfile = useCallback(async () => {
    if (!workspaceId || !editingCustomProfile || !editingCustomProfile.name.trim() || !editingCustomProfile.modelId.trim()) return;
    setCustomSaving(true);
    setError(null);
    try {
      await updateCustomLlmProfile(
        workspaceId,
        editingCustomProfile.endpointId,
        editingCustomProfile.profileId,
        {
          name: editingCustomProfile.name.trim(),
          modelId: editingCustomProfile.modelId.trim(),
          contextWindow: editingCustomProfile.contextWindow,
          maxOutputTokens: editingCustomProfile.maxOutputTokens,
        },
      );
      setEditingCustomProfile(null);
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : t.saveError);
    } finally {
      setCustomSaving(false);
    }
  }, [workspaceId, editingCustomProfile, reload, t]);

  function fallbackControls(selector: string, label: string, vision: boolean) {
    const config = bundle.data?.custom;
    const candidates = customProfiles.filter(({ profile: p }) => p.selector !== selector && p.canBeFallback &&
      p.supportsTools && p.verifiedAt && (!vision || p.supportsVision))
      .map(({ endpoint, profile }) => ({ id: profile.id, name: customProfileLabel(endpoint, profile) }));
    return <ProfileFallbackControls key={selector} label={label} candidates={candidates} disabled={customSaving}
      policy={config?.fallbacks?.[selector]} hasDeploymentProvider={config?.hasDeploymentProvider}
      save={async policy => { await setProfileFallback(workspaceId, selector, policy); await reload(); }} />;
  }
  const [tokenModel, setTokenModel] = useState("");
  const tokenModels = menu?.managedRouteModels?.standard?.filter(m => m.alias.startsWith("aliyun-token-plan:")) ?? [];
  const selectedToken = tokenModels.find(m => m.alias === tokenModel) ?? tokenModels[0];
  const pinnedModels = Object.values(menu?.managedRouteModels ?? {}).flat().filter((m, index, all) =>
    !m.alias.startsWith("aliyun-token-plan:") && modelRoutes.some(r => r.modelAlias === m.alias) &&
    all.findIndex(other => other.alias === m.alias) === index);

  const onModelRouteChange = useCallback(async (tier: CustomLlmTier, value: string) => {
    if (!workspaceId) return;
    setError(null);
    try {
      if (!value || value === "auto") await clearWorkspaceModelRoute(workspaceId, tier);
      else if (value.startsWith("managed:")) {
        await setWorkspaceModelRoute(workspaceId, tier, { modelAlias: value.slice("managed:".length) });
      } else if (value.startsWith("custom:")) {
        await setWorkspaceModelRoute(workspaceId, tier, { profileId: value.slice("custom:".length) });
      }
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : t.saveError);
    }
  }, [workspaceId, reload, t]);

  const onDecisionRouteChange = useCallback(async (value: string) => {
    if (!workspaceId || decisionSaving) return;
    setError(null);
    const separator = value.indexOf(":");
    const mode = value === "llm_only" ? "llm_only" : value.slice(0, separator);
    const target = value.slice(separator + 1);
    const shadowSampleRate = mode === "shadow" && target.startsWith("1:") ? 1 : 0.1;
    const modelAlias = value === "llm_only" ? null : mode === "shadow" ? target.slice(target.indexOf(":") + 1) : target;
    if (mode !== "llm_only" && mode !== "shadow" && mode !== "hybrid" && mode !== "classifier_first") return;
    if (mode !== "llm_only") {
      const model = decisionRouting?.models.find((candidate) => candidate.alias === modelAlias);
      if (!model) return;
      const hybrid = mode === "hybrid";
      const workspaceFirst = mode === "classifier_first";
      const classifierFirst = workspaceFirst || (hybrid && !!model.classifierFirst);
      const ok = await confirmDialog({
        title: classifierFirst ? t.decisionFirstConfirmTitle : hybrid ? t.decisionHybridConfirmTitle : t.decisionConfirmTitle,
        description: (workspaceFirst ? t.decisionWorkspaceFirstConfirmBody : classifierFirst ? t.decisionFirstConfirmBody : hybrid ? t.decisionHybridConfirmBody : t.decisionConfirmBody)
          .replace("{scope}", model.classifierFirst?.operationIds?.join(", ") ?? t.decisionFirstAllEligible)
          .replace("{model}", model.displayName)
          .replace("{percent}", String(Math.round((mode === "shadow" ? shadowSampleRate : decisionRouting?.shadowSampleRate ?? 0.1) * 100)))
          .replace("{count}", String(model.hybridOperations.length)),
        confirmLabel: classifierFirst ? t.decisionFirstConfirmCta : hybrid ? t.decisionHybridConfirmCta : t.decisionConfirmCta,
      });
      if (!ok) return;
    }
    setDecisionSaving(true);
    try {
      await setWorkspaceDecisionRouting(
        workspaceId,
        mode === "llm_only" ? { mode: "llm_only" }
          : mode === "shadow" ? { mode, modelAlias: modelAlias!, shadowSampleRate }
          : { mode, modelAlias: modelAlias! },
      );
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : t.saveError);
    } finally {
      setDecisionSaving(false);
    }
  }, [workspaceId, decisionSaving, decisionRouting, reload, t]);

  const onDeleteCustomProfile = useCallback(async (endpoint: CustomLlmEndpoint, profile: CustomLlmProfile) => {
    if (!workspaceId) return;
    const label = customProfileLabel(endpoint, profile);
    const ok = await confirmDialog({
      title: t.customDeleteTitle,
      description: t.customDeleteBody.replace("{name}", label),
      variant: "destructive",
      confirmLabel: t.deleteCta,
    });
    if (!ok) return;
    try {
      await deleteCustomLlmProfile(workspaceId, endpoint.id, profile.id);
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : t.saveError);
    }
  }, [workspaceId, customProfileLabel, reload, t]);

  // Tier defaults (§4.4): "registry" = follow the registry (row deleted),
  // `a:<alias>` = curated same-class pin, `p:<id>` = metered profile (picker
  // prominence only; the L8 estimate→confirm still gates every metered
  // spend). Writes are owner/admin server-side; a member's attempt surfaces
  // the 403 inline.
  const onDefaultChange = useCallback(async (cls: WorkspaceModelDefault["modelClass"], value: string) => {
    if (!workspaceId) return;
    setError(null);
    try {
      if (!value || value === "registry") await clearWorkspaceModelDefault(workspaceId, cls);
      else if (value.startsWith("a:")) await setWorkspaceModelDefault(workspaceId, cls, { modelAlias: value.slice(2) });
      else if (value.startsWith("p:")) await setWorkspaceModelDefault(workspaceId, cls, { meteredProfileId: value.slice(2) });
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : t.saveError);
    }
  }, [workspaceId, reload, t]);

  const onDelete = useCallback(async (profile: MeteredProfile) => {
    if (!workspaceId) return;
    const ok = await confirmDialog({
      title: t.deleteTitle,
      description: t.deleteBody.replace("{name}", `${nameFor(profile.modelAlias)} / ${profile.name}`),
      variant: "destructive",
      confirmLabel: t.deleteCta,
    });
    if (!ok) return;
    try {
      await deleteMeteredProfile(workspaceId, profile.id);
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : t.saveError);
    }
  }, [workspaceId, reload, t]);

  return (
    <div className="space-y-5">
      <div>
        <h3 className="text-sm font-semibold">{t.title}</h3>
        <p className="mt-1 text-[12.5px] leading-relaxed text-muted-foreground">{t.blurb}</p>
      </div>

      <div role="tablist" aria-label={t.viewsLabel} className="grid grid-cols-3 gap-1 rounded-xl bg-muted/55 p-1">
        {(["routing", "providers", "advanced"] as ModelsView[]).map((view) => {
          const label = view === "routing" ? t.viewRouting : view === "providers" ? t.viewProviders : t.viewAdvanced;
          const selected = activeView === view;
          return (
            <button
              key={view}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => setActiveView(view)}
              className={`rounded-lg px-3 py-2 text-[12.5px] font-medium transition-colors ${selected
                ? "bg-background text-foreground shadow-sm ring-1 ring-border/60"
                : "text-muted-foreground hover:bg-background/50 hover:text-foreground"}`}
            >
              {label}
            </button>
          );
        })}
      </div>

      {error ? (
        <p className="rounded-md bg-destructive/10 px-3 py-2 text-[12px] text-destructive">{error}</p>
      ) : null}

      {activeView === "routing" ? (
        loading ? (
          <ModelsViewSkeleton cards={4} columns />
        ) : (
          <section className="space-y-4" role="tabpanel">
            <div>
              <div className="text-[13px] font-medium">{t.customRoutingTitle}</div>
              <p className="mt-0.5 text-[11.5px] leading-relaxed text-muted-foreground">{t.customRoutingBlurb}</p>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              {CUSTOM_TIERS.map((tier) => {
                const current = modelRoutes.find((setting) => setting.tier === tier);
                const tierLabel = tier === "standard"
                  ? t.classStandard
                  : tier === "pro"
                    ? t.classPro
                    : tier === "max"
                      ? t.classMax
                      : t.classResearch;
                const managedModels = menu?.managedRouteModels?.[tier] ?? Object.values(menuClasses)
                  .flat()
                  .filter((model, index, all) =>
                    model.tier === tier &&
                    model.class !== "metered" &&
                    all.findIndex((candidate) => candidate.alias === model.alias) === index,
                  );
                const providerName = (provider: string) => provider === "openai-codex"
                  ? t.providerChatGpt
                  : provider === "gemini"
                    ? t.providerGemini
                    : provider.startsWith("openai-compat:")
                      ? t.providerOpenAiCompatible
                      : provider;
                const items: SearchableSelectItem[] = [
                  { value: "auto", label: t.autoRouting, hint: t.autoRoutingHint, badge: t.defaultBadge },
                  ...managedModels.map((model) => ({
                    value: `managed:${model.alias}`,
                    label: model.displayName,
                    hint: providerName(model.provider),
                    badge: t.exactBadge,
                  })),
                  ...customProfiles.map(({ endpoint, profile }) => ({
                    value: `custom:${profile.id}`,
                    label: customProfileLabel(endpoint, profile),
                    hint: profile.modelId,
                  })),
                ];
                if (current?.modelAlias && !managedModels.some((model) => model.alias === current.modelAlias)) {
                  items.push({
                    value: `managed:${current.modelAlias}`,
                    label: t.unavailableModel.replace("{model}", current.modelDisplayName ?? t.unknownModel),
                    hint: t.unavailableModelHint,
                    badge: t.exactBadge,
                  });
                }
                const value = current?.modelAlias
                  ? `managed:${current.modelAlias}`
                  : current?.profileId
                    ? `custom:${current.profileId}`
                    : "auto";
                return (
                  <div key={tier} className="space-y-2 rounded-xl border border-border/70 bg-muted/15 p-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[12.5px] font-medium">{tierLabel}</span>
                      <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] text-muted-foreground">
                        {current?.modelAlias ? t.exactBadge : current?.profileId ? t.customBadge : t.autoRouting}
                      </span>
                    </div>
                    <SearchableSelect
                      value={value}
                      onValueChange={(next) => void onModelRouteChange(tier, next)}
                      items={items}
                      className="max-md:min-h-11"
                      popupClassName="max-md:[&_[role=option]]:min-h-11 max-md:[&_input]:text-base"
                      placeholder={t.autoRouting}
                      aria-label={tierLabel}
                    />
                  </div>
                );
              })}
            </div>
            {customProfiles.length === 0 ? (
              <div className="flex items-center justify-between gap-3 rounded-xl border border-dashed border-border px-3.5 py-3">
                <p className="text-[11.5px] text-muted-foreground">{t.noCustomProfiles}</p>
                <Button variant="outline" size="sm" onClick={() => setActiveView("providers")}>{t.routingEmptyCta}</Button>
              </div>
            ) : null}

            <div className="space-y-3 border-t border-border/70 pt-4">
              <div>
                <div className="text-[13px] font-medium">{t.decisionRoutingTitle}</div>
                <p className="mt-0.5 text-[11.5px] leading-relaxed text-muted-foreground">{t.decisionRoutingBlurb}</p>
              </div>
              <div className="space-y-2 rounded-xl border border-border/70 bg-muted/15 p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[12.5px] font-medium">{t.decisionClassifierLabel}</span>
                  <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] text-muted-foreground">
                    {decisionRouting?.mode === "classifier_first"
                      ? t.decisionWorkspaceFirstBadge
                      : decisionRouting?.mode === "hybrid"
                      ? decisionRouting.operatorOverride
                        ? selectedDecisionModel?.classifierFirst ? t.decisionFirstBadge : t.decisionOperatorOverrideBadge
                        : selectedHybridOperationCount > 0
                        ? t.decisionHybridBadge.replace("{count}", String(selectedHybridOperationCount))
                        : t.decisionHybridFallbackBadge
                      : decisionRouting?.mode === "shadow"
                      ? t.decisionShadowBadge.replace("{percent}", String(Math.round((decisionRouting.shadowSampleRate ?? 0.1) * 100)))
                      : t.decisionLlmOnly}
                  </span>
                </div>
                <SearchableSelect
                  value={decisionRouteValue}
                  onValueChange={(next) => void onDecisionRouteChange(next)}
                  disabled={decisionSaving}
                  items={[
                    {
                      value: "llm_only",
                      label: t.decisionLlmOnly,
                      hint: t.decisionLlmOnlyHint,
                      badge: t.defaultBadge,
                    },
                    ...(decisionRouting?.models ?? []).flatMap((model) => [
                      {
                        value: `classifier_first:${model.alias}`,
                        label: t.decisionFirstOption.replace("{model}", model.displayName),
                        hint: t.decisionWorkspaceFirstScope,
                        badge: t.decisionWorkspaceFirstBadge,
                      },
                      ...([0.1, 1] as const).map((rate) => ({
                        value: `shadow:${rate}:${model.alias}`,
                        label: t.decisionShadowOption.replace("{model}", model.displayName).replace("{percent}", String(rate * 100)),
                        hint: t.decisionShadowHint.replace("{percent}", String(rate * 100)),
                        badge: t.decisionShadowBadge.replace("{percent}", String(rate * 100)),
                      })),
                      ...(model.classifierFirst ? [{
                        value: `hybrid:${model.alias}`,
                        label: t.decisionLegacyHybridOption.replace("{model}", model.displayName),
                        hint: t.decisionFirstScope.replace("{scope}", model.classifierFirst.operationIds?.join(", ") ?? t.decisionFirstAllEligible),
                        badge: t.decisionFirstBadge,
                      }] : []),
                      ...(model.hybridOperations.length > 0 && !model.classifierFirst ? [{
                        value: `hybrid:${model.alias}`,
                        label: t.decisionHybridOption.replace("{model}", model.displayName),
                        hint: t.decisionHybridHint.replace("{count}", String(model.hybridOperations.length)),
                        badge: t.decisionHybridBadge.replace("{count}", String(model.hybridOperations.length)),
                      }] : []),
                    ]),
                    ...(decisionRouting?.mode === "hybrid"
                      && selectedDecisionModel
                      && !selectedDecisionModel.classifierFirst
                      && selectedHybridOperationCount === 0
                      ? [{
                          value: `hybrid:${selectedDecisionModel.alias}`,
                          label: t.decisionHybridOption.replace("{model}", selectedDecisionModel.displayName),
                          hint: decisionRouting.operatorOverride
                            ? t.decisionOperatorOverrideHint
                            : t.decisionHybridRevokedHint,
                          badge: decisionRouting.operatorOverride
                            ? t.decisionOperatorOverrideBadge
                            : t.decisionHybridFallbackBadge,
                        }]
                      : []),
                    ...(decisionRouting
                      && decisionRouting.mode !== "llm_only"
                      && decisionRouting.modelAlias
                      && !decisionRouting.models.some((model) => model.alias === decisionRouting.modelAlias)
                      ? [{
                          value: decisionRouteValue,
                          label: t.unavailableModel.replace("{model}", decisionRouting.modelAlias),
                          hint: t.decisionUnavailableModelHint,
                        }]
                      : []),
                  ]}
                  placeholder={t.decisionLlmOnly}
                  aria-label={t.decisionClassifierLabel}
                />
                {decisionRouting?.models.length === 0 ? (
                  <p className="text-[11.5px] leading-relaxed text-muted-foreground">{t.decisionUnavailable}</p>
                ) : null}
                <p className="text-[11.5px] leading-relaxed text-muted-foreground">
                  {(decisionRouting?.mode === "classifier_first"
                    ? t.decisionWorkspaceFirstConfirmBody
                    : decisionRouting?.mode === "hybrid" && selectedDecisionModel?.classifierFirst
                    ? t.decisionFirstConfirmBody
                    : decisionRouting?.operatorOverride
                    ? t.decisionOperatorOverrideNotice
                    : decisionRouting?.models.some((model) => model.classifierFirst)
                    ? t.decisionFirstAvailable
                    : selectedHybridOperationCount > 0
                    ? t.decisionHybridAvailable
                    : t.decisionWorkspaceFirstAvailable
                  ).replace("{count}", String(selectedHybridOperationCount))
                    .replace("{model}", selectedDecisionModel?.displayName ?? decisionRouting?.modelAlias ?? "")
                    .replace("{scope}", selectedDecisionModel?.classifierFirst?.operationIds?.join(", ") ?? t.decisionFirstAllEligible)}
                </p>
              </div>
            </div>
          </section>
        )
      ) : null}

      {activeView === "providers" ? (
        loading ? (
          <ModelsViewSkeleton cards={3} />
        ) : (
          <div className="space-y-4" role="tabpanel">
            <p className="text-xs leading-relaxed text-muted-foreground">{t.fallbackHint}</p>
            {deploymentCapabilities().selfManagedProviders ? (
              <section className="rounded-xl border border-border/70 px-4 pb-4">
                <CodexProviderCard />
              </section>
            ) : null}

            {deploymentCapabilities().selfManagedProviders && <>
              <CodingPlanCard workspaceId={workspaceId} />
              <CodingPlanCard workspaceId={workspaceId} plan="aliyun-token-plan" onChanged={reload}>
                {selectedToken && <>
                  <SearchableSelect aria-label={t.modelIdLabel} value={selectedToken.alias} onValueChange={setTokenModel}
                    placeholder={t.modelIdLabel} className="min-h-11 md:min-h-8"
                    items={tokenModels.map(m => ({ value: m.alias, label: m.displayName }))} />
                  {fallbackControls(selectedToken.alias, selectedToken.displayName, false)}
                </>}
              </CodingPlanCard>
            </>}

            <section className="rounded-xl border border-border/70 p-4">
              <WorkspaceLlmKeyBlock embedded showCustomEndpoints={false}>
                {bundle.data?.custom.geminiModels?.map(m => <details key={m.alias}>
                  <summary className="cursor-pointer py-3 text-xs">{m.name} · {m.alias}</summary>
                  {fallbackControls(`gemini:${m.alias}`, m.alias, m.vision)}
                </details>)}
              </WorkspaceLlmKeyBlock>
            </section>

            <section className="rounded-xl border border-border/70 p-4">
              <CustomLlmEndpointsBlock embedded onChanged={reload} />
            </section>

            {pinnedModels.length > 0 && <section className="rounded-xl border border-border/70 p-4">
              <div className="text-[13px] font-medium">{t.exactBadge} · {t.fallbackModel}</div>
              {pinnedModels.map(m => <details key={m.alias}>
                <summary className="cursor-pointer py-3 text-xs">{m.displayName} · {m.alias}</summary>
                {fallbackControls(`managed:${m.alias}`, m.alias, m.capabilities.vision)}
              </details>)}
            </section>}
            <section className="space-y-3 rounded-xl border border-border/70 p-4">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <div className="text-[13px] font-medium">{t.customProfilesTitle}</div>
                  <p className="mt-0.5 text-[11.5px] leading-relaxed text-muted-foreground">{t.customProfilesBlurb}</p>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={customEndpoints.length === 0}
                  onClick={() => {
                    setEditingCustomProfile(null);
                    setShowCustomCreate((current) => !current);
                  }}
                >
                  <Plus className="mr-1 size-3.5" aria-hidden />
                  {showCustomCreate ? t.cancelCreateCta : t.addProfileCta}
                </Button>
              </div>

              <ul className="divide-y divide-border/70">
                {customProfiles.map(({ endpoint, profile }) => {
                  const assigned = customTierDefaults
                    .filter((setting) => setting.profileId === profile.id)
                    .map((setting) => setting.tier === "standard"
                      ? t.classStandard
                      : setting.tier === "pro"
                        ? t.classPro
                        : setting.tier === "max"
                          ? t.classMax
                          : t.classResearch);
                  return (
                    <li key={profile.id} className="space-y-3 py-2.5">
                      <div className="flex items-center gap-3">
                        <Layers3 className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[13px] font-medium">{customProfileLabel(endpoint, profile)}</div>
                          <div className="truncate text-[11.5px] text-muted-foreground">
                            {profile.modelId}
                            {` · ${profile.supportsVision ? t.readsImages : t.textOnly}`}
                            {assigned.length > 0 ? ` · ${t.assignedTo.replace("{tiers}", assigned.join(", "))}` : ""}
                          </div>
                        </div>
                        <Button variant="ghost" size="icon" aria-label={t.editProfileCta} onClick={() => startCustomProfileEdit(endpoint, profile)}>
                          <Pencil className="size-3.5" aria-hidden />
                        </Button>
                        <Button variant="ghost" size="icon" aria-label={t.deleteCta} onClick={() => void onDeleteCustomProfile(endpoint, profile)}>
                          <Trash2 className="size-3.5" aria-hidden />
                        </Button>
                      </div>
                      {fallbackControls(profile.selector, customProfileLabel(endpoint, profile), profile.supportsVision)}
                      {editingCustomProfile?.profileId === profile.id ? (
                        <div className="space-y-3 border-t border-border/60 pt-3">
                          <div>
                            <div className="text-[12.5px] font-medium">{t.customEditTitle}</div>
                            <p className="mt-0.5 text-[11.5px] text-muted-foreground">{t.customEditBlurb}</p>
                          </div>
                          <div className="grid gap-2 sm:grid-cols-2">
                            <label className="space-y-1 text-[11.5px] text-muted-foreground">
                              {t.profileNameLabel}
                              <input value={editingCustomProfile.name} onChange={(event) => setEditingCustomProfile((current) => current ? { ...current, name: event.target.value } : current)} maxLength={80} className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-[16px] text-foreground md:text-[12.5px]" />
                            </label>
                            <label className="space-y-1 text-[11.5px] text-muted-foreground">
                              {t.modelIdLabel}
                              <input value={editingCustomProfile.modelId} onChange={(event) => setEditingCustomProfile((current) => current ? { ...current, modelId: event.target.value } : current)} maxLength={200} spellCheck={false} className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-[16px] text-foreground md:text-[12.5px]" />
                            </label>
                            <label className="space-y-1 text-[11.5px] text-muted-foreground">
                              {t.contextLabel}
                              <input type="number" min={1024} max={4000000} value={editingCustomProfile.contextWindow} onChange={(event) => setEditingCustomProfile((current) => current ? { ...current, contextWindow: Number(event.target.value) } : current)} className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-[16px] text-foreground md:text-[12.5px]" />
                            </label>
                            <label className="space-y-1 text-[11.5px] text-muted-foreground">
                              {t.outputLabel}
                              <input type="number" min={64} max={262144} value={editingCustomProfile.maxOutputTokens} onChange={(event) => setEditingCustomProfile((current) => current ? { ...current, maxOutputTokens: Number(event.target.value) } : current)} className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-[16px] text-foreground md:text-[12.5px]" />
                            </label>
                          </div>
                          <div className="flex items-center gap-2">
                            <Button
                              size="sm"
                              disabled={customSaving
                                || !editingCustomProfile.name.trim()
                                || !editingCustomProfile.modelId.trim()
                                || editingCustomProfile.contextWindow < 1024
                                || editingCustomProfile.contextWindow > 4000000
                                || editingCustomProfile.maxOutputTokens < 64
                                || editingCustomProfile.maxOutputTokens > 262144}
                              onClick={() => void onUpdateCustomProfile()}
                            >
                              <Pencil className="mr-1 size-3.5" aria-hidden />
                              {customSaving ? t.testingProfile : t.updateProfileCta}
                            </Button>
                            <Button variant="ghost" size="sm" disabled={customSaving} onClick={() => setEditingCustomProfile(null)}>
                              {t.cancelCreateCta}
                            </Button>
                          </div>
                        </div>
                      ) : null}
                    </li>
                  );
                })}
                {customProfiles.length === 0 ? (
                  <li className="py-3 text-[12.5px] text-muted-foreground">
                    {t.noCustomProfiles}
                  </li>
                ) : null}
              </ul>

              {showCustomCreate ? (
                <div className="space-y-3 border-t border-border/70 pt-3">
                  <div className="text-[12.5px] font-medium">{t.customCreateTitle}</div>
                  {customEndpoints.length === 0 ? (
                    <p className="text-[11.5px] text-muted-foreground">{t.customCreateNeedsEndpoint}</p>
                  ) : (
                    <div className="grid gap-2 sm:grid-cols-2">
                      <Select value={newCustomEndpointId} onValueChange={(value) => { if (value) setNewCustomEndpointId(value); }}>
                        <SelectTrigger size="sm" aria-label={t.endpointLabel} className="text-[16px] md:text-xs">
                          <span>{customEndpoints.find((endpoint) => endpoint.id === newCustomEndpointId)?.name ?? t.endpointPlaceholder}</span>
                        </SelectTrigger>
                        <SelectContent>
                          {customEndpoints.map((endpoint) => (
                            <SelectItem key={endpoint.id} value={endpoint.id}>{endpoint.name}</SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <input value={newCustomName} onChange={(event) => setNewCustomName(event.target.value)} placeholder={t.customNamePlaceholder} maxLength={80} className="rounded-md border border-border bg-background px-2.5 py-1.5 text-[16px] md:text-[12.5px]" />
                      <input value={newCustomModelId} onChange={(event) => setNewCustomModelId(event.target.value)} placeholder={t.customModelPlaceholder} maxLength={200} spellCheck={false} className="rounded-md border border-border bg-background px-2.5 py-1.5 text-[16px] sm:col-span-2 md:text-[12.5px]" />
                      <label className="space-y-1 text-[11.5px] text-muted-foreground">
                        {t.contextLabel}
                        <input type="number" min={1024} max={4000000} value={newCustomContextWindow} onChange={(event) => setNewCustomContextWindow(Number(event.target.value))} className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-[16px] md:text-[12.5px]" />
                      </label>
                      <label className="space-y-1 text-[11.5px] text-muted-foreground">
                        {t.outputLabel}
                        <input type="number" min={64} max={262144} value={newCustomMaxOutput} onChange={(event) => setNewCustomMaxOutput(Number(event.target.value))} className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-[16px] md:text-[12.5px]" />
                      </label>
                      <div className="sm:col-span-2">
                        <Button size="sm" disabled={customSaving || !newCustomEndpointId || !newCustomName.trim() || !newCustomModelId.trim()} onClick={() => void onCreateCustomProfile()}>
                          <Plus className="mr-1 size-3.5" aria-hidden />
                          {customSaving ? t.testingProfile : t.createProfileCta}
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              ) : null}
            </section>
          </div>
        )
      ) : null}

      {activeView === "advanced" ? (
        <div className="space-y-4" role="tabpanel">
          {!loading ? (
            <section className="space-y-2.5 rounded-xl border border-border/70 p-4">
              <div>
                <div className="text-[13px] font-medium">{t.defaultsTitle}</div>
                <p className="mt-0.5 text-[11.5px] leading-relaxed text-muted-foreground">{t.defaultsBlurb}</p>
                {models.length > 0 && profiles.length === 0 ? (
                  <p className="mt-2 text-[11.5px] text-muted-foreground">{t.defaultsNoProfilesHint}</p>
                ) : null}
              </div>
              {DEFAULTABLE_CLASSES.map((cls) => {
                const curated = menuClasses[cls] ?? [];
                const current = defaults.find((d) => d.modelClass === cls);
                const value = current?.meteredProfileId ? `p:${current.meteredProfileId}` : current?.modelAlias ? `a:${current.modelAlias}` : "registry";
                const classLabel = cls === "standard-pro" ? t.classStandardPro : cls === "max" ? t.classMax : t.classResearch;
                const registryLabel = curated[0]?.displayName ?? "";
                const seenWire = new Set(curated[0] ? [curated[0].apiModelId] : []);
                const pins = curated.slice(1).filter((model) => {
                  if (seenWire.has(model.apiModelId)) return false;
                  seenWire.add(model.apiModelId);
                  return true;
                });
                const items: SearchableSelectItem[] = [
                  { value: "registry", label: registryLabel, badge: t.defaultBadge },
                  ...pins.map((model) => ({ value: `a:${model.alias}`, label: model.displayName })),
                  ...profiles.map((profile) => ({
                    value: `p:${profile.id}`,
                    label: `${nameFor(profile.modelAlias)} / ${profile.name}`,
                    hint: t.roundsLabel.replace("{rounds}", String(profile.toolRounds)),
                  })),
                ];
                return (
                  <div key={cls} className="flex items-center gap-3">
                    <span className="w-28 shrink-0 text-[12.5px]">{classLabel}</span>
                    <SearchableSelect value={value} onValueChange={(next) => void onDefaultChange(cls, next)} items={items} placeholder={registryLabel} className="flex-1" aria-label={classLabel} />
                  </div>
                );
              })}
            </section>
          ) : null}

          {loading ? (
            <ModelsViewSkeleton cards={2} />
          ) : models.length === 0 ? (
            <p className="rounded-xl border border-dashed border-border/70 px-3 py-4 text-[12.5px] text-muted-foreground">{t.empty}</p>
          ) : (
            <section className="space-y-3 rounded-xl border border-border/70 p-4">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <div className="text-[13px] font-medium">{t.profilesTitle}</div>
                  <p className="mt-0.5 text-[11.5px] leading-relaxed text-muted-foreground">{t.profilesBlurb}</p>
                </div>
                <Button variant="outline" size="sm" onClick={() => setShowMeteredCreate((current) => !current)}>
                  <Plus className="mr-1 size-3.5" aria-hidden />
                  {showMeteredCreate ? t.cancelCreateCta : t.addProfileCta}
                </Button>
              </div>
              <ul className="divide-y divide-border/70">
                {profiles.map((profile) => {
                  const estimate = estimates[profile.id];
                  return (
                    <li key={profile.id} className="flex items-center gap-3 py-2.5">
                      <Gauge className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[13px] font-medium">{nameFor(profile.modelAlias)} / {profile.name}</div>
                        <div className="text-[11.5px] text-muted-foreground">
                          {t.roundsLabel.replace("{rounds}", String(profile.toolRounds))}
                          {billingAvailable && estimate ? ` · ${t.estimateLabel.replace("{min}", String(estimate.minCredits)).replace("{max}", String(estimate.maxCredits))}` : ""}
                        </div>
                      </div>
                      <Button variant="ghost" size="icon" aria-label={t.renameCta} onClick={() => {
                        void (async () => {
                          if (!workspaceId) return;
                          const value = await promptDialog({ title: t.renameTitle, description: t.renameBody.replace("{name}", `${nameFor(profile.modelAlias)} / ${profile.name}`), defaultValue: profile.name, confirmLabel: t.renameCta });
                          if (!value || !value.trim() || value.trim() === profile.name) return;
                          try {
                            await updateMeteredProfile(workspaceId, profile.id, { name: value.trim().slice(0, 60) });
                            await reload();
                          } catch (err) {
                            setError(err instanceof Error ? err.message : t.saveError);
                          }
                        })();
                      }}>
                        <Pencil className="size-3.5" aria-hidden />
                      </Button>
                      <Button variant="ghost" size="icon" aria-label={t.deleteCta} onClick={() => void onDelete(profile)}>
                        <Trash2 className="size-3.5" aria-hidden />
                      </Button>
                    </li>
                  );
                })}
                {profiles.length === 0 ? (
                  <li className="py-3 text-[12.5px] text-muted-foreground">{t.noProfiles}</li>
                ) : null}
              </ul>
              {showMeteredCreate ? (
                <div className="space-y-3 border-t border-border/70 pt-3">
                  <div className="text-[12.5px] font-medium">{t.createTitle}</div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Select value={newModel} onValueChange={(value) => { if (value) setNewModel(value); }}>
                      <SelectTrigger size="sm" aria-label={t.modelLabel} className="min-w-40 text-[16px] md:text-xs"><span>{newModel ? nameFor(newModel) : t.modelPlaceholder}</span></SelectTrigger>
                      <SelectContent>{models.map((model) => <SelectItem key={model.alias} value={model.alias}>{model.displayName}</SelectItem>)}</SelectContent>
                    </Select>
                    <input value={newName} onChange={(event) => setNewName(event.target.value)} placeholder={t.namePlaceholder} maxLength={60} className="w-36 rounded-md border border-border bg-background px-2.5 py-1.5 text-[16px] md:text-[12.5px]" />
                    <label className="flex items-center gap-1.5 text-[12px] text-muted-foreground">
                      {t.roundsInputLabel}
                      <input type="number" min={10} max={200} value={newRounds} onChange={(event) => setNewRounds(Number(event.target.value))} className="w-20 rounded-md border border-border bg-background px-2 py-1.5 text-[16px] tabular-nums md:text-[12.5px]" />
                    </label>
                    <Button size="sm" disabled={saving || !newModel || !newName.trim()} onClick={() => void onCreate()}>
                      <Plus className="mr-1 size-3.5" aria-hidden />{t.createCta}
                    </Button>
                  </div>
                  <p className="text-[11.5px] text-muted-foreground">{t.createHint}</p>
                </div>
              ) : null}
            </section>
          )}

        </div>
      ) : null}
    </div>
  );
}
