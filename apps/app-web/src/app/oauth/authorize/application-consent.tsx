"use client";

import { ConsentAccountSwitch } from "./consent-account-switch";

/** Application-only native consent, using the canonical signed review. [COMP:app-web/application-consent] */
import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { AppWindow, ArrowRight, KeyRound } from "lucide-react";
import { TeamAvatar } from "@/components/team-avatar";
import { Button } from "@/components/ui/button";
import { UserAvatar } from "@/components/ui/user-avatar";
import {
  applicationConsentSignInUrl,
  decideApplicationConsent,
  fetchApplicationConsent,
  type ApplicationConsentReview,
} from "@/lib/api/application-consent";
import { useT } from "@/lib/i18n/client";

type Decision = "allow" | "deny";
type State =
  | { kind: "loading" | "error" }
  | { kind: "ready"; review: ApplicationConsentReview }
  | { kind: "submitting"; review: ApplicationConsentReview; decision: Decision };

export function ApplicationConsent() {
  const t = useT().applicationConsent;
  const params = useSearchParams();
  const appId = params?.get("application") ?? "";
  const req = params?.get("req") ?? "";
  const service = params?.get("service") === "1";
  const [state, setState] = useState<State>({ kind: "loading" });
  const generation = useRef(0);

  useEffect(() => {
    let controller: AbortController | undefined;
    function invalidate() {
      generation.current++;
      controller?.abort();
    }
    async function load() {
      invalidate();
      setState({ kind: "loading" });
      if (document.hidden) return;
      controller = new AbortController();
      const version = generation.current;
      try {
        const review = await fetchApplicationConsent(appId, req, controller.signal, service);
        if (version === generation.current) setState({ kind: "ready", review });
      } catch (error) {
        if (version !== generation.current) return;
        if (error instanceof Error && error.message === "application_signin_required") {
          try {
            window.location.assign(applicationConsentSignInUrl(appId, req, window.location.href, service));
            return;
          } catch { /* Show unavailable when the sign-in URL cannot be built. */ }
        }
        setState({ kind: "error" });
      }
    }
    void load();
    document.addEventListener("visibilitychange", load);
    return () => {
      invalidate();
      document.removeEventListener("visibilitychange", load);
    };
  }, [appId, req, service]);

  async function decide(decision: Decision) {
    if (state.kind !== "ready") return;
    const version = generation.current;
    const { review } = state;
    setState({ kind: "submitting", review, decision });
    try {
      const redirect = await decideApplicationConsent(appId, req, review, decision, service);
      if (version === generation.current) window.location.assign(redirect);
    } catch {
      if (version === generation.current) setState({ kind: "error" });
    }
  }

  const review = "review" in state ? state.review : undefined;
  const account = review?.account;
  const accountIdentifier = account && (account.email || t.accountId.replace("{id}", account.id));
  const workspace = review?.workspaces[0];
  const submitting = state.kind === "submitting";

  return (
    <main className="flex min-h-dvh items-center justify-center bg-muted/30 px-4 py-8">
      <section className="w-full min-w-0 max-w-md rounded-2xl border border-border bg-card p-5 text-card-foreground shadow-sm sm:p-8">
        <header className="space-y-4">
          <div aria-hidden="true" className="flex items-center gap-2 text-muted-foreground">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/icon-192.png" alt="" width="44" height="44" className="size-11 rounded-xl" />
            {review && <>
              <ArrowRight className="size-4" />
              <span className="grid size-11 place-items-center rounded-xl border border-border bg-muted/40 text-foreground">
                <AppWindow className="size-5" />
              </span>
            </>}
          </div>
          <h1 className="text-2xl leading-tight font-semibold tracking-tight [overflow-wrap:anywhere]">
            {review ? t.connectTo.replace("{app}", () => review.clientName?.trim() || t.unnamed) : t.title}
          </h1>
        </header>

        {state.kind === "loading" && <p role="status" className="mt-4 text-sm text-muted-foreground">{t.loading}</p>}
        {state.kind === "error" && <p role="alert" className="mt-4 text-sm">{t.unavailable}</p>}
        {state.kind === "error" && <ConsentAccountSwitch />}

        {review && account && workspace && (
          <>
            <dl className="mt-5">
              <div className="grid grid-cols-[auto_1fr] items-center gap-x-3 rounded-xl bg-muted/60 p-4">
                <dt className="col-start-2 text-xs font-medium text-muted-foreground">{t.signingInAs}</dt>
                <dd className="contents">
                  <span aria-hidden="true" className="col-start-1 row-span-2 row-start-1">
                    <UserAvatar name={account.name || undefined} email={account.email || undefined} avatarUrl={account.avatarUrl} size={40} />
                  </span>
                  <span className="col-start-2 min-w-0 [overflow-wrap:anywhere]">
                    <span className="block font-semibold">{account.name || accountIdentifier}</span>
                    {account.name && account.name !== accountIdentifier && (
                      <span className="block text-sm text-muted-foreground">{accountIdentifier}</span>
                    )}
                    {!submitting && <ConsentAccountSwitch />}
                  </span>
                </dd>
              </div>
              <div className="mt-5 flex items-center justify-between gap-4 border-b border-border pb-3 text-sm">
                <dt className="text-muted-foreground">{t.workspace}</dt>
                <dd className="flex min-w-0 items-center gap-2 text-end font-medium">
                  <span aria-hidden="true"><TeamAvatar {...workspace} size="sm" /></span>
                  <span className="min-w-0 [overflow-wrap:anywhere]">{workspace.name}</span>
                </dd>
              </div>
              <div className="flex items-center justify-between gap-4 pt-3 text-sm">
                <dt className="text-muted-foreground">{t.scope}</dt>
                <dd className="flex items-center gap-2 font-medium">
                  <KeyRound aria-hidden="true" className="size-4 text-muted-foreground" />
                  {review.scope === "read" ? t.read : t.readWrite}
                </dd>
              </div>
            </dl>
            {service && (
              <p className="mt-3 text-sm leading-relaxed text-muted-foreground">{
                review.serviceAccess?.accessMode === "membership-email" ? t.directoryEmailExplanation
                  : review.serviceAccess?.accessMode === "membership" ? t.membershipExplanation : t.serviceExplanation
              }</p>
            )}
            {review.application.resources.length > 0 && (
              <div className="mt-5 space-y-2">
                <h2 className="text-sm font-semibold">{t.resources}</h2>
                <ul className="divide-y divide-border">
                  {review.application.resources.map((resource, index) => (
                    <li key={index} className="space-y-1 py-3 text-sm [overflow-wrap:anywhere]">
                      <p className="font-medium">{resource.typeKey}</p>
                      <p>{t.selection}: {resource.selector.kind === "self" ? t.self : resource.selector.ids.join(", ")}</p>
                      <p>{t.actions}: {resource.actions.join(", ")}</p>
                      <p>{t.readFields}: {resource.readFields.join(", ")}</p>
                      <p>{t.writeFields}: {resource.writeFields.join(", ")}</p>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <div className="mt-6 flex gap-3">
              <Button size="lg" className="flex-1 max-sm:min-h-11" disabled={submitting} onClick={() => void decide("allow")}>
                {state.kind === "submitting" && state.decision === "allow" ? t.submitting : t.allow}
              </Button>
              <Button size="lg" className="flex-1 max-sm:min-h-11" variant="outline" disabled={submitting} onClick={() => void decide("deny")}>
                {state.kind === "submitting" && state.decision === "deny" ? t.submitting : t.deny}
              </Button>
            </div>
          </>
        )}
      </section>
    </main>
  );
}
