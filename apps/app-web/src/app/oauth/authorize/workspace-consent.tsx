"use client";

import { ConsentAccountSwitch } from "./consent-account-switch";
/** Brian and Assistant workspace consent. [COMP:app-web/workspace-consent] */
import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { AppWindow, ArrowRight, Building2, Check, Clock3, Database, KeyRound, Link2, LoaderCircle } from 'lucide-react';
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
  | { kind: 'approved'; review: WorkspaceConsentReview }
  | { kind: 'submitting'; review: WorkspaceConsentReview; decision: Decision };
export function WorkspaceConsent() {
  const dictionary = useT(), t = dictionary.applicationConsent, copy = dictionary.workspaceConsent;
  const params = useSearchParams(), req = params?.get('req') ?? '', assistantId = params?.get('assistant') ?? undefined;
  const [state, setState] = useState<State>({ kind: 'loading' }), [workspaceId, setWorkspaceId] = useState('');
  const [scope, setScope] = useState<'read' | 'read_write'>('read'), [workspaceAccess, setWorkspaceAccess] = useState(true);
  const selectedWorkspace = 'review' in state ? state.review.workspaces.find(w => w.id === workspaceId) : undefined;
  const memoryOnly = selectedWorkspace?.memoryOnly === true;
  const generation = useRef(0);
  const selection = useRef<{ req: string; assistantId?: string; accountId?: string; workspaceId: string } | null>(null);
  useEffect(() => {
    let controller: AbortController | undefined;
    const clear = () => { generation.current++; controller?.abort(); setState({ kind: 'loading' }); };
    const load = () => {
      clear(); if (document.hidden) return;
      controller = new AbortController(); const version = generation.current;
      fetchWorkspaceConsent(req, assistantId, controller.signal).then(review => {
        if (version !== generation.current) return;
        const previous = selection.current;
        const chosen = review.workspaces.length === 1 ? review.workspaces[0].id
          : review.accountId && previous?.accountId === review.accountId && previous.req === req && previous.assistantId === assistantId
            && review.workspaces.some(workspace => workspace.id === previous.workspaceId) ? previous.workspaceId : '';
        setWorkspaceId(chosen); setScope(review.scope);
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
    if (state.kind !== 'ready' || decision === 'allow' && !selectedWorkspace) return;
    const version = generation.current, review = state.review; setState({ kind: 'submitting', review, decision });
    try {
      const redirect = await decideWorkspaceConsent(req, assistantId, review, { ...(selectedWorkspace && { workspaceId }), decision, grantedScope: scope, workspaceAccess: workspaceAccess && !memoryOnly });
      if (version !== generation.current) return;
      if (decision === 'allow') setState({ kind: 'approved', review });
      window.location.assign(redirect);
    } catch { if (version === generation.current) setState({ kind: 'error' }); }
  }
  const review = 'review' in state ? state.review : undefined;
  const submitting = state.kind === 'submitting';
  const client = review?.clientName?.trim();
  const forClient = (template: string, fallback: string) => client ? template.replace('{app}', () => client) : fallback;
  const approved = state.kind === 'approved';
  if (approved || (state.kind === 'submitting' && state.decision === 'allow')) {
    return (
      <main className="flex min-h-dvh items-center justify-center bg-muted/40 px-4 py-6">
        <section role="status" aria-atomic="true" className="w-full min-w-0 max-w-md rounded-3xl border border-border bg-card px-5 py-10 text-center text-card-foreground shadow-sm">
          <div aria-hidden="true" className="relative mx-auto mb-6 grid size-18 place-items-center rounded-[1.25rem] bg-[#080d15] shadow-sm">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/icon-192.png" alt="" width="52" height="52" />
            <span className="absolute -right-1.5 -bottom-1 grid size-7 place-items-center rounded-full bg-card">
              {approved
                ? <Check className="size-6 rounded-full bg-emerald-700 p-1 text-white" strokeWidth={3} />
                : <LoaderCircle className="size-5 motion-safe:animate-spin" />}
            </span>
          </div>
          <h1 className="text-balance text-2xl font-semibold tracking-tight">{approved ? copy.approved : copy.approving}</h1>
          <p className="mt-2 text-balance leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
            {approved ? forClient(copy.sendingTo, copy.sendingToApp) : copy.keepOpen}
          </p>
        </section>
      </main>
    );
  }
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
            {review ? copy.requestTitle.replace('{app}', () => client || t.unnamed) : copy.title}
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
            <fieldset className="space-y-1.5" disabled={submitting}>
              <legend className="mb-1.5 text-sm font-medium">{t.workspace}</legend>
              {!review.workspaces.length && <p className="text-sm text-muted-foreground">{copy.noWorkspaces}</p>}
              {review.workspaces.map(workspace => (
                <label key={workspace.id} className="flex max-md:min-h-11 [@media(pointer:coarse)]:min-h-11 cursor-pointer items-center gap-2.5 rounded-lg border border-border px-3 py-2 text-sm has-[:checked]:border-interaction">
                  <input type="radio" className="accent-interaction" name="consent-workspace" value={workspace.id} checked={workspaceId === workspace.id}
                    onChange={() => {
                      selection.current = { req, assistantId, accountId: review.accountId, workspaceId: workspace.id };
                      setWorkspaceId(workspace.id);
                    }} />
                  <Building2 aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 [overflow-wrap:anywhere]">{workspace.name}</span>
                </label>
              ))}
            </fieldset>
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
            {review.workspaces.length > 0 && <p id="consent-next" className="col-span-2 text-balance text-center text-sm text-muted-foreground [overflow-wrap:anywhere]">
              {forClient(copy.continueIn, copy.continueInApp)}
            </p>}
            <Button variant="outline" size="lg" disabled={submitting} onClick={() => void decide('deny')}>
              {state.kind === 'submitting' && state.decision === 'deny' ? t.submitting : t.deny}
            </Button>
            <Button size="lg" aria-describedby={review.workspaces.length ? 'consent-next' : undefined} disabled={submitting || !selectedWorkspace} onClick={() => void decide('allow')}>
              {t.allow}
              <ArrowRight aria-hidden="true" className="size-4" />
            </Button>
          </footer>
        </>}
      </section>
    </main>
  );
}
