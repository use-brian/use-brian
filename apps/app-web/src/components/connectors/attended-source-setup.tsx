"use client";

/** Owner-reviewed shared source setup. [COMP:app-web/attended-source-setup] */
import Link from 'next/link';
import { format } from '@/lib/i18n';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ApplicationManagementCommand, ApplicationManagementResult, AttendedConnectorSetupInput } from '@use-brian/shared';
import { useWorkspaceContext } from '@/lib/workspace-context';
import { useT } from '@/lib/i18n/client';
import { useCachedResource, invalidateSurfaceCache } from '@/lib/surface-cache';
import { projectionRemainingMs, useProtectedProjection } from '@/lib/use-protected-projection';
import { applicationManagementCacheKey, ApplicationManagementError, executeApplicationManagement, fetchApplicationManagement } from '@/lib/api/applications';
import { WORKSPACE_IDENTITY_REFRESH_EVENT } from '@/lib/workspace-identity-events';
import { ORGANIZATION_CHANGED_EVENT } from '@/lib/api/workspace-access';
import { authFetch } from '@/lib/auth-fetch';
import { publicRuntimeConfig } from '@/lib/runtime-public-config';
import { useAssistantsData } from '@/app/w/[workspaceId]/studio/assistants/use-assistants-data';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Button } from '@/components/ui/button';
import { confirmDialog } from '@/components/ui/confirm-dialog';

const fieldClass = 'min-h-8 max-sm:min-h-11 w-full rounded-md border border-border bg-background px-3 py-2 text-base md:text-sm';
const pretty = (value: unknown) => JSON.stringify(value, null, 2);
type Review = { result: ApplicationManagementResult; input: AttendedConnectorSetupInput; assistantId: string; expiresAt: number; reviewId: string };

type SetupCallbacks = { instanceId: string; onCredentialsSaved: () => void; onSourceChanged: () => void };

export function AttendedSourceSetup(props: SetupCallbacks) {
  const { instanceId } = props;
  const { workspaceId, me, role } = useWorkspaceContext();
  const t = useT().attendedSourceSetup;
  if (role !== 'owner') return <p className="text-sm text-muted-foreground">{t.ownerOnly}</p>;
  const changed = () => {
    invalidateSurfaceCache(`${applicationManagementCacheKey(workspaceId, me.id)}:connector:${instanceId}:hint`);
    props.onSourceChanged();
  };
  return <AssistantSelection key={`${workspaceId}:${me.id}:${instanceId}:${role}`} workspaceId={workspaceId} viewerId={me.id} {...props} onSourceChanged={changed} />;
}

type SetupProps = SetupCallbacks & { workspaceId: string; viewerId: string };

function AssistantPicker({ label, options, value, locked, onChange }: {
  label: string;
  options: { id: string; name: string; placementDepartmentName?: string | null }[];
  value: string | null;
  locked?: boolean;
  onChange: (id: string) => void;
}) {
  const t = useT().attendedSourceSetup;
  return <Select items={options.map(item => ({ value: item.id, label: item.name }))}
    disabled={locked || !options.length} value={value}
    onValueChange={id => { if (id && !locked) onChange(id); }}>
    <SelectTrigger aria-label={label} className="w-full min-w-0 max-sm:min-h-11">
      <SelectValue placeholder={t.chooseAssistant} className="min-w-0 truncate" />
    </SelectTrigger>
    <SelectContent>{options.map(item => <SelectItem key={item.id} value={item.id}>
      <span className="min-w-0 truncate">{item.name}{item.placementDepartmentName ? ' · ' + item.placementDepartmentName : ''}</span>
    </SelectItem>)}</SelectContent>
  </Select>;
}

function AssistantSelection(props: SetupProps) {
  const t = useT().attendedSourceSetup;
  const { assistants, error, refresh } = useAssistantsData(props.workspaceId);
  const [choice, setChoice] = useState<string | null>(null);
  const options = (assistants ?? []).filter(item => item.workspaceId === props.workspaceId);
  const selected = choice === null && options.length === 1 ? options[0] : options.find(item => item.id === choice);
  function picker(locked: boolean) {
    return <div className="min-w-0 space-y-1">
      <p className="font-medium">{t.assistant}</p>
      <AssistantPicker label={t.assistant} options={options} value={selected?.id ?? null} locked={locked} onChange={setChoice} />
      {selected && <code className="block select-all break-all text-xs text-muted-foreground">{selected.id}</code>}
      <p className="text-xs text-muted-foreground">{t.assistantHint}</p>
    </div>;
  }
  if (!selected) return <section aria-label={t.title} className="min-w-0 space-y-3 rounded-lg border border-border p-4 text-sm">
    <h3 className="font-semibold">{t.title}</h3>
    {picker(false)}
    {(error || assistants && !options.length) ? <><p role="alert">{t.unavailable}</p>
      <Button className="max-sm:min-h-11" onClick={() => void refresh()}>{t.refresh}</Button></> : null}
  </section>;
  return <OwnerSetup key={selected.id} {...props} assistantId={selected.id} assistantName={selected.name} options={options} picker={picker} />;
}

function OwnerSetup({ workspaceId, viewerId, instanceId, onCredentialsSaved, onSourceChanged, assistantId, assistantName, options, picker }: SetupProps & {
  assistantId: string; assistantName: string; options: { id: string; name: string }[]; picker: (locked: boolean) => React.ReactNode;
}) {
  const t = useT().attendedSourceSetup;
  const key = `${applicationManagementCacheKey(workspaceId, viewerId)}:connector:${instanceId}:assistant:${assistantId}`;
  const [pairingKey, setPairingKey] = useState('');
  const [token, setToken] = useState(''), [busy, setBusy] = useState(false), [uncertain, setUncertain] = useState(false);
  const [message, setMessage] = useState(''), [identity, setIdentity] = useState<ApplicationManagementResult | null>(null), [review, setReview] = useState<Review | null>(null);
  const [tenant, setTenant] = useState(''), [audience, setAudience] = useState(''), [sourceBaseUrl, setSourceBaseUrl] = useState('');
  const [probeTool, setProbeTool] = useState(''), [probeJson, setProbeJson] = useState('{}');
  const [actionTools, setActionTools] = useState(''), [idempotencyKey, setIdempotencyKey] = useState('');
  const preparedReview = useRef<Review | null>(null);
  const epoch = useRef(0), alive = useRef(true), pending = useRef(false), dialog = useRef<AbortController | null>(null);
  const purge = useCallback(() => { epoch.current++; dialog.current?.abort(); pending.current = false; setBusy(false); setPairingKey(''); setToken(''); setReview(null); setIdentity(null); setMessage(''); setTenant(''); setAudience(''); setSourceBaseUrl(''); setProbeTool(''); setProbeJson('{}'); setActionTools(''); setIdempotencyKey(''); }, []);
  const resource = useCachedResource(key, () => fetchApplicationManagement(workspaceId, viewerId, undefined, undefined, instanceId, assistantId), { expiresInMs: projectionRemainingMs });
  const data = useProtectedProjection(key, resource.data, purge, resource.refresh);
  useEffect(() => {
    alive.current = true;
    const changed = (event: Event) => { const w = (event as CustomEvent<{workspaceId?: string}>).detail?.workspaceId; if (w && w !== workspaceId) return; preparedReview.current = null; purge(); invalidateSurfaceCache(key); };
    window.addEventListener(WORKSPACE_IDENTITY_REFRESH_EVENT, changed); window.addEventListener(ORGANIZATION_CHANGED_EVENT, changed);
    return () => { alive.current = false; preparedReview.current = null; epoch.current++; dialog.current?.abort(); window.removeEventListener(WORKSPACE_IDENTITY_REFRESH_EVENT, changed); window.removeEventListener(ORGANIZATION_CHANGED_EVENT, changed); };
  }, [key, workspaceId, purge]);
  useEffect(() => {
    const candidate = preparedReview.current;
    if (!candidate || !data) return;
    // First refresh installs the profile created by our own review. Present the
    // receipt only after the protected projection accepts that new metadata.
    const current = data.sources.items.find(item => item.id === candidate.result.profileId);
    if (current?.connectorInstanceId === instanceId && candidate.assistantId === assistantId && (!current.setupAssistantId || current.setupAssistantId === assistantId) && current.status === 'pending' && candidate.expiresAt > Date.now()) {
      preparedReview.current = null;
      setReview(candidate);
    }
  }, [data, assistantId, instanceId]);
  useEffect(() => {
    if (!review) return;
    const timer = setTimeout(() => { dialog.current?.abort(); setReview(null); setMessage(t.expired); }, Math.max(0, review.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [review, t.expired]);
  const blocked = busy || uncertain || !data;
  const sources = data?.sources.items.filter(item => item.connectorInstanceId === instanceId) ?? [];
  const liveSources = sources.filter(item => item.status !== 'revoked');
  const source = liveSources[0] ?? sources[0];
  const configured = options.find(item => item.id === source?.setupAssistantId);
  const activeProfileId = typeof review?.result.profileId === 'string' ? review.result.profileId : source?.attendedProfile ? source.id : null;
  const status = !data ? (resource.error ? t.unavailable : t.loading) : !source ? t.notConfigured : liveSources.length > 1 ? t.unavailable : source.status === 'qualified' ? (source.attendedProfile?.startsWith('attended_governed_') ? t.qualified : t.unavailable) : source.status === 'pending' ? t.pending : source.status === 'revoked' ? t.revoked : t.unavailable;

  async function run(work: () => Promise<void>) {
    if (pending.current || blocked) return;
    pending.current = true; setBusy(true); setMessage('');
    const generation = epoch.current;
    try { await work(); }
    catch (error) {
      if (!alive.current || generation !== epoch.current) return;
      setReview(null);
      if (error instanceof ApplicationManagementError && error.uncertain) { setUncertain(true); setMessage(t.uncertain); }
      else setMessage(t.unavailable);
    } finally { if (alive.current && generation === epoch.current) { pending.current = false; setBusy(false); } }
  }
  async function command(command: ApplicationManagementCommand) {
    const generation = epoch.current;
    const result = await executeApplicationManagement(workspaceId, command);
    if (!alive.current || generation !== epoch.current) return null;
    return result;
  }
  async function saveCredentials(generateSigningSecret = false) {
    const generation = epoch.current;
    if (generateSigningSecret) {
      const controller = new AbortController();
      dialog.current = controller;
      const accepted = await confirmDialog({ signal: controller.signal, title: t.pair, description: t.pairHint, confirmLabel: t.pair, cancelLabel: t.cancel });
      dialog.current = null;
      if (!accepted || controller.signal.aborted || !alive.current || generation !== epoch.current) return;
    }
    setPairingKey('');
    let response: Response;
    try { response = await authFetch(`${publicRuntimeConfig().apiUrl ?? 'http://localhost:4000'}/api/workspaces/${encodeURIComponent(workspaceId)}/connectors/${encodeURIComponent(instanceId)}/credentials`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ authType: 'bearer', bearerToken: token, ...(generateSigningSecret ? { generateSigningSecret: true } : {}) }), cache: 'no-store' }); }
    catch { throw new ApplicationManagementError('effect_uncertain', true); }
    if (!alive.current || generation !== epoch.current) return;
    setToken(''); setReview(null);
    if (!response.ok) { if ([401,403,404].includes(response.status)) invalidateSurfaceCache(key); throw new ApplicationManagementError('access_unavailable', response.status >= 500); }
    if (generateSigningSecret) {
      const result = await response.json().catch(() => null);
      if (!alive.current || generation !== epoch.current) return;
      if (typeof result?.signingSecret !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(result.signingSecret)) {
        throw new ApplicationManagementError('effect_uncertain', true);
      }
      setPairingKey(result.signingSecret);
    }
    setMessage(t.credentialsSaved); onCredentialsSaved(); await resource.refresh();
  }
  async function prepareReview() {
    let probeInput: Record<string, unknown>;
    try { const value: unknown = JSON.parse(probeJson); if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(); probeInput = value as Record<string, unknown>; }
    catch { setMessage(t.invalidJson); return; }
    setPairingKey('');
    const input: AttendedConnectorSetupInput = { instanceId, tenant: tenant.trim(), audience: audience.trim(), sourceBaseUrl: sourceBaseUrl.trim(), probeTool: probeTool.trim(), probeInput,
      ...(actionTools.trim() ? { actions: { tools: actionTools.split('\n').map(value => value.trim()).filter(Boolean), idempotencyMetadataKey: idempotencyKey.trim() } } : {}) };
    const result = await command({ kind: 'connector.source.review', assistantId, input });
    if (!result) return;
    onSourceChanged();
    if (typeof result.reviewId !== 'string' || typeof result.expiresAt !== 'string' || result.connectorInstanceId !== instanceId || result.workspaceId !== workspaceId || result.userId !== viewerId || result.assistantId !== assistantId || !Number.isFinite(Date.parse(result.expiresAt))) throw new Error('Invalid review');
    preparedReview.current = { result, input, assistantId, reviewId: result.reviewId, expiresAt: Date.parse(result.expiresAt) };
    await resource.refresh();
  }
  async function apply() {
    if (!review || review.assistantId !== assistantId || blocked || review.expiresAt <= Date.now() || dialog.current && !dialog.current.signal.aborted) return;
    const selected = review, generation = epoch.current;
    const controller = new AbortController(); dialog.current?.abort(); dialog.current = controller;
    const accepted = await confirmDialog({ signal: controller.signal, title: t.apply, description: [assistantName, t.confirm].join(' — '), confirmLabel: t.apply, cancelLabel: t.cancel,
      content: <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all text-xs">{pretty({ ...selected.result, input: selected.input })}</pre> });
    dialog.current = null;
    if (!accepted || controller.signal.aborted || generation !== epoch.current || selected.expiresAt <= Date.now()) return;
    await run(async () => { const result = await command({ kind: 'connector.source.apply', assistantId: selected.assistantId, reviewId: selected.reviewId }); if (!result) return; setReview(null); onSourceChanged(); setMessage(result.state === 'qualified' ? t.qualified : t.unavailable); await resource.refresh(); });
  }
  async function revoke() {
    if (!activeProfileId || blocked) return;
    const generation = epoch.current, controller = new AbortController();
    dialog.current?.abort(); dialog.current = controller;
    const accepted = await confirmDialog({ signal: controller.signal, title: t.revoke, description: configured ? [configured.name, t.revokeHint].join(' — ') : t.revokeHint, confirmLabel: t.revoke, cancelLabel: t.cancel });
    dialog.current = null;
    if (!accepted || controller.signal.aborted || generation !== epoch.current) return;
    await run(async () => { const result = await command({ kind: 'connector.source.revoke', profileId: activeProfileId }); if (!result) return; setReview(null); onSourceChanged(); await resource.refresh(); });
  }
  async function refresh() { const generation = epoch.current; const refreshed = await resource.refresh(); if (alive.current && generation === epoch.current && refreshed) { setUncertain(false); setMessage(''); setReview(null); } }
  const fields = [[t.tenant, tenant, setTenant], [t.audience, audience, setAudience], [t.sourceBaseUrl, sourceBaseUrl, setSourceBaseUrl], [t.probeTool, probeTool, setProbeTool]] as const;
  return <section className="min-w-0 space-y-3 rounded-lg border border-border p-4 text-sm" aria-label={t.title}>
    <h3 className="font-semibold">{t.title}</h3><p>{t.boundary}</p>
    {picker(busy || uncertain || !!review)}
    <p role="status">{review ? t.pending : status}</p>
    {configured && source.status !== 'revoked' && <p className="break-words">{t.setupAssistant} <strong>{configured.name}</strong>
      <code className="block select-all break-all text-xs">{configured.id}</code></p>}
    {message && <p role="alert">{message}</p>}
    <Button className="max-sm:min-h-11" disabled={busy} onClick={() => void refresh()}>{t.refresh}</Button>
    {data && <>
      {!review && <>
      <label className="block">{t.bearer}<input className={fieldClass} type="password" autoComplete="new-password" value={token} disabled={blocked || !!review} onChange={event => setToken(event.target.value)} /></label>
      <Button className="max-sm:min-h-11" disabled={blocked || !!review || !token || /[\r\n]/.test(token)} onClick={() => void run(saveCredentials)}>{t.saveCredentials}</Button>
      <Button variant="outline" className="max-sm:min-h-11 h-auto whitespace-normal" disabled={blocked || !token || /[\r\n]/.test(token)} onClick={() => void run(() => saveCredentials(true))}>{t.pair}</Button>
      {pairingKey && <div className="space-y-2 rounded-md bg-muted p-3">
        <p>{t.pairOnce}</p>
        <code className="block break-all select-all text-xs">{instanceId}</code>
        <input className={fieldClass} aria-label={t.pairKey} autoComplete="off" readOnly value={pairingKey} onFocus={event => event.currentTarget.select()} />
        <Button variant="outline" className="max-sm:min-h-11" onClick={() => setPairingKey('')}>{t.hideKey}</Button>
      </div>}
      <Button className="max-sm:min-h-11" disabled={blocked || !!review} onClick={() => void run(async () => { const result = await command({ kind: 'connector.identity.prepare', assistantId }); if (result) setIdentity(result); })}>{t.prepare}</Button>
      {identity && <div><p>{t.publicMaterial}</p><pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all text-xs">{pretty(identity)}</pre></div>}
      <fieldset disabled={blocked || !!review} className="space-y-3">
        {fields.map(([label, value, setValue]) => <label key={label} className="block">{label}<input className={fieldClass} value={value} onChange={event => setValue(event.target.value)} /></label>)}
        <label className="block">{t.probeInput}<textarea className={fieldClass} value={probeJson} onChange={event => setProbeJson(event.target.value)} /></label>
        <details><summary className="min-h-8 max-sm:min-h-11 cursor-pointer">{t.actions}</summary><p>{t.actionsHint}</p><label className="block">{t.actionTools}<textarea className={fieldClass} value={actionTools} onChange={event => setActionTools(event.target.value)} /></label><label className="block">{t.idempotencyKey}<input className={fieldClass} value={idempotencyKey} onChange={event => setIdempotencyKey(event.target.value)} /></label></details>
      </fieldset>
      </>}
      {!review && <Button className="max-sm:min-h-11" disabled={blocked || liveSources.length > 0 || !identity || !tenant.trim() || !audience.trim() || !sourceBaseUrl.trim() || !probeTool.trim() || !!actionTools.trim() && !idempotencyKey.trim()} onClick={() => void run(prepareReview)}>{t.review}</Button>}
      {review && <><p>{t.mapping}</p><pre className="max-h-80 overflow-auto whitespace-pre-wrap break-all text-xs">{pretty({ ...review.result, input: review.input })}</pre><Button className="max-sm:min-h-11" disabled={blocked} onClick={() => void apply()}>{t.apply}</Button></>}
      {activeProfileId && (review || source?.status !== 'revoked') && <Button className="max-sm:min-h-11" variant="outline" disabled={blocked} onClick={() => void revoke()}>{t.revoke}</Button>}
    </>}
  </section>;
}

/** Navigation only. The assistant route rechecks source access for this viewer. */
export function SignedConnectorTools({ instanceId }: { instanceId: string }) {
  const { workspaceId, me, role } = useWorkspaceContext();
  const t = useT().attendedSourceSetup;
  const { assistants, error, refresh } = useAssistantsData(workspaceId);
  const options = (assistants ?? []).filter(item => item.workspaceId === workspaceId);
  const [choice, setChoice] = useState<string | null>(null);
  // Only the reviewing owner may have a setup hint. Never use the primary
  // assistant as the target when a review is unavailable or ambiguous.
  const key = role === 'owner' ? `${applicationManagementCacheKey(workspaceId, me.id)}:connector:${instanceId}:hint` : null;
  const resource = useCachedResource(key, () =>
    fetchApplicationManagement(workspaceId, me.id, undefined, undefined, instanceId),
    { expiresInMs: projectionRemainingMs });
  const data = useProtectedProjection(key, resource.data, () => setChoice(null), resource.refresh);
  useEffect(() => {
    const reset = (event: Event) => {
      const target = (event as CustomEvent<{ workspaceId?: string }>).detail?.workspaceId;
      if (target && target !== workspaceId) return;
      setChoice(null);
      if (key) invalidateSurfaceCache(key);
    };
    window.addEventListener(WORKSPACE_IDENTITY_REFRESH_EVENT, reset);
    window.addEventListener(ORGANIZATION_CHANGED_EVENT, reset);
    return () => {
      window.removeEventListener(WORKSPACE_IDENTITY_REFRESH_EVENT, reset);
      window.removeEventListener(ORGANIZATION_CHANGED_EVENT, reset);
    };
  }, [key, workspaceId]);
  const live = data?.sources.items.filter(item => item.connectorInstanceId === instanceId && item.status !== 'revoked') ?? [];
  const source = live.length === 1 ? live[0] : null;
  const configured = source?.status === 'qualified' && source.attendedProfile?.startsWith('attended_governed_')
    ? options.find(item => item.id === source.setupAssistantId) : undefined;
  const selected = configured ?? options.find(item => item.id === choice);
  const query = selected && new URLSearchParams({
    assistant: selected.id, tab: 'tools', subTab: 'connectors', connectorInstanceId: instanceId,
  });
  return <div className="min-w-0 space-y-2 text-sm">
    <p>{t.signedTools}</p>
    {!configured && (error || (assistants && !options.length)
      ? <><p role="status">{t.unavailable}</p><Button variant="outline" className="max-sm:min-h-11" onClick={() => void refresh()}>{t.refresh}</Button></>
      : <AssistantPicker label={t.chooseAssistant} options={options} value={selected?.id ?? null} onChange={setChoice} />)}
    {selected && <Link href={`/w/${encodeURIComponent(workspaceId)}/studio/assistants?${query}`}
      className="inline-flex min-h-11 max-w-full items-center rounded-md border border-border px-3 font-medium hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring sm:min-h-9">
      <span className="break-words">{format(t.viewTools, { assistant: selected.name })}</span>
    </Link>}
  </div>;
}
