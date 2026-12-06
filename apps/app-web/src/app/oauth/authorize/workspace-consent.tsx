"use client";

import { ConsentAccountSwitch } from "./consent-account-switch";
/** Brian and Assistant workspace consent. [COMP:app-web/workspace-consent] */
import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { AppWindow, ArrowRight, Building2, Clock3, Database, KeyRound, Link2, LoaderCircle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { getUserInfo } from '@/lib/user';
import { useT } from '@/lib/i18n/client';
import { fetchWorkspaceConsent, decideWorkspaceConsent, workspaceConsentSignInUrl, type WorkspaceConsentReview } from '@/lib/api/workspace-consent';
type Decision = 'allow' | 'deny';
type State =
  | { kind: 'loading' | 'error' }
  | { kind: 'ready'; review: WorkspaceConsentReview }
  | { kind: 'submitting'; review: WorkspaceConsentReview; decision: Decision };
export function WorkspaceConsent() {
  const dictionary = useT(), t = dictionary.applicationConsent, copy = dictionary.workspaceConsent;
  const params = useSearchParams(), req = params?.get('req') ?? '', assistantId = params?.get('assistant') ?? undefined;
  const [state, setState] = useState<State>({ kind: 'loading' }), [workspaceId, setWorkspaceId] = useState('');
  const [scope, setScope] = useState<'read' | 'read_write'>('read'), [workspaceAccess, setWorkspaceAccess] = useState(true);
  const selectedWorkspace = 'review' in state ? state.review.workspaces.find(w => w.id === workspaceId) : undefined;
  const memoryOnly = selectedWorkspace?.memoryOnly === true;
  const generation = useRef(0);
  useEffect(() => {
    let controller: AbortController | undefined;
    const clear = () => { generation.current++; controller?.abort(); setState({ kind: 'loading' }); };
    const load = () => {
      clear(); if (document.hidden) return;
      controller = new AbortController(); const version = generation.current;
      fetchWorkspaceConsent(req, assistantId, controller.signal).then(review => {
        if (version !== generation.current) return;
        setWorkspaceId(review.workspaces[0]?.id ?? ''); setScope(review.scope);
        setWorkspaceAccess(review.workspaceAccessAvailable);
        setState({ kind: 'ready', review });
      }, error => {
        if (version !== generation.current) return;
        if (error instanceof Error && error.message === 'workspace_signin_required') {
          try { window.location.assign(workspaceConsentSignInUrl(req, assistantId)); return; } catch { /* Show unavailable. */ }
        }
        setState({ kind: 'error' });
      });
    };
    const visibility = () => { if (document.hidden) clear(); else load(); };
    load(); document.addEventListener('visibilitychange', visibility);
    return () => { generation.current++; controller?.abort(); document.removeEventListener('visibilitychange', visibility); };
  }, [req, assistantId]);
  async function decide(decision: Decision) {
    if (state.kind !== 'ready') return;
    const version = generation.current, review = state.review; setState({ kind: 'submitting', review, decision });
    try {
      const redirect = await decideWorkspaceConsent(req, assistantId, review, { workspaceId, decision, grantedScope: scope, workspaceAccess: workspaceAccess && !memoryOnly });
      if (version === generation.current) window.location.assign(redirect);
    } catch { if (version === generation.current) setState({ kind: 'error' }); }
  }
  const review = 'review' in state ? state.review : undefined;
  const submitting = state.kind === 'submitting';
  const profile = review?.accountId ? getUserInfo() : null;
  const accountLabel = review?.accountId && (profile?.id === review.accountId && (profile.email || profile.name)
    || t.accountId.replace('{id}', review.accountId));

  return (
    <main className="flex min-h-dvh items-center justify-center bg-muted/40 px-4 py-6 text-foreground sm:py-12">
      <section aria-labelledby="consent-title" className="w-full min-w-0 max-w-md overflow-hidden rounded-2xl border border-border bg-card text-card-foreground shadow-sm">
        <header className="border-b border-border px-5 py-6 text-center sm:px-8 sm:py-7">
          <div aria-hidden="true" className="mb-4 flex items-center justify-center">
            <span className="grid size-14 place-items-center rounded-2xl bg-[#080d15] shadow-sm">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src="/icon-192.png" alt="" width="40" height="40" className="size-10" />
            </span>
            {review && <>
              <span className="flex items-center text-muted-foreground">
                <span className="w-3 border-t border-border" />
                <Link2 className="mx-1 size-4" />
                <span className="w-3 border-t border-border" />
              </span>
              <span className="grid size-14 place-items-center rounded-2xl border border-border bg-muted/40">
                <AppWindow className="size-6" />
              </span>
            </>}
          </div>
          <h1 id="consent-title" className="text-balance text-2xl leading-tight font-semibold tracking-tight [overflow-wrap:anywhere]">
            {review ? copy.requestTitle.replace('{app}', () => review.clientName?.trim() || t.unnamed) : copy.title}
          </h1>
          {review && <p className="mt-2 text-pretty text-sm leading-relaxed text-muted-foreground">
            {review.assistantId ? copy.assistantExplanation : copy.explanation}
          </p>}
        </header>

        {state.kind === 'loading' && <p role="status" className="flex items-center justify-center gap-2 px-5 py-6 text-sm text-muted-foreground">
          <LoaderCircle aria-hidden="true" className="size-4 motion-safe:animate-spin" />{t.loading}
        </p>}
        {state.kind === 'error' && <p role="alert" className="px-5 py-6 text-center text-sm sm:px-8">{t.unavailable}</p>}

        {state.kind === 'error' && <div className="px-5 sm:px-8"><ConsentAccountSwitch /></div>}
        {review && <>
          <div className="space-y-4 px-5 py-5 sm:px-8">
            <div>
              {accountLabel && <p className="text-sm [overflow-wrap:anywhere]">
                <span className="block text-xs text-muted-foreground">{t.signingInAs}</span>
                {accountLabel}
              </p>}
              {!submitting && <ConsentAccountSwitch />}
            </div>
            <div className="space-y-1.5">
              <label htmlFor="consent-workspace" className="block text-sm font-medium">{t.workspace}</label>
              <Select value={workspaceId} onValueChange={value => setWorkspaceId(value ?? '')} disabled={submitting || !review.workspaces.length}>
                <SelectTrigger id="consent-workspace" className="w-full gap-2.5 px-3 data-[size=default]:h-9">
                  <Building2 aria-hidden="true" className="size-4 text-muted-foreground" />
                  <SelectValue className="min-w-0"><span className="truncate">{selectedWorkspace?.name ?? copy.noWorkspaces}</span></SelectValue>
                </SelectTrigger>
                <SelectContent>{review.workspaces.map(w => <SelectItem key={w.id} value={w.id}><span className="truncate">{w.name}</span></SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <label htmlFor="consent-scope" className="block text-sm font-medium">{t.scope}</label>
              <Select value={scope} onValueChange={value => setScope(value === 'read_write' ? 'read_write' : 'read')} disabled={submitting}>
                <SelectTrigger id="consent-scope" className="w-full gap-2.5 px-3 data-[size=default]:h-9">
                  <KeyRound aria-hidden="true" className="size-4 text-muted-foreground" />
                  <SelectValue>{scope === 'read' ? t.read : t.readWrite}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="read">{t.read}</SelectItem>
                  {review.scope === 'read_write' && <SelectItem value="read_write">{t.readWrite}</SelectItem>}
                </SelectContent>
              </Select>
            </div>

            {review.workspaceAccessAvailable && (
              <label className="flex items-start justify-between gap-2 rounded-xl border border-border bg-muted/35 p-3.5">
                <span className="min-w-0 space-y-1">
                  <span id="workspace-permission" className="block text-sm font-semibold">{dictionary.apiKeys.workspaceAccessLabel}</span>
                  <span id="workspace-permission-details" className="block text-sm leading-relaxed text-muted-foreground">
                    {memoryOnly ? copy.memoryOnly : copy.operations}
                    {!memoryOnly && <span className="mt-2.5 flex flex-wrap gap-x-3 gap-y-1.5 text-xs">
                      <span className="inline-flex items-center gap-1"><Database aria-hidden="true" className="size-3.5" />{copy.sharedOnly}</span>
                      <span className="inline-flex items-center gap-1"><Clock3 aria-hidden="true" className="size-3.5" />{copy.expires}</span>
                    </span>}
                  </span>
                </span>
                <Checkbox className="mt-0.5" aria-labelledby="workspace-permission" aria-describedby="workspace-permission-details"
                  checked={workspaceAccess && !memoryOnly} onCheckedChange={setWorkspaceAccess} disabled={submitting || review.workspaceAccessRequired || memoryOnly} />
              </label>
            )}
            {memoryOnly && !review.workspaceAccessAvailable && <p className="text-sm text-muted-foreground">{copy.memoryOnly}</p>}
          </div>

          <footer className="grid grid-cols-2 gap-3 border-t border-border px-5 py-4 sm:px-8">
            <Button variant="outline" size="lg" disabled={submitting || !workspaceId} onClick={() => void decide('deny')}>
              {state.kind === 'submitting' && state.decision === 'deny' ? t.submitting : t.deny}
            </Button>
            <Button size="lg" disabled={submitting || !workspaceId} onClick={() => void decide('allow')}>
              {state.kind === 'submitting' && state.decision === 'allow' ? t.submitting : t.allow}
              <ArrowRight aria-hidden="true" className="size-4" />
            </Button>
          </footer>
        </>}
      </section>
    </main>
  );
}
