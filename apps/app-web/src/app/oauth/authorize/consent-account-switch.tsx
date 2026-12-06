"use client";

import { useSyncExternalStore } from "react";
import { useSearchParams } from "next/navigation";
import { buttonVariants } from "@/components/ui/button";
import { getAccountsDir } from "@/lib/accounts";
import { consentLoginUrl, consentReturnUrl } from "@/lib/consent-navigation";
import { desktopBridge } from "@/lib/desktop-auth-source";
import { getUserInfo } from "@/lib/user";
import { isHostedEdition } from "@/lib/edition";
import { useT } from "@/lib/i18n/client";

// The account directory and the browser origin become available after hydration.
const subscribe = () => () => {};
const client = () => true;
const server = () => false;

function useAccountLinks() {
  const params = useSearchParams();
  const hydrated = useSyncExternalStore(subscribe, client, server);
  if (!hydrated) return undefined;
  if (!params || desktopBridge()) return null;
  try {
    const review = consentReturnUrl(params, window.location.origin);
    const login = consentLoginUrl(review, true);
    // Only the hosted auth primary implements the saved-account directory.
    const currentId = getUserInfo()?.id;
    const accounts = isHostedEdition() ? getAccountsDir().filter(account =>
      typeof account?.id === "string" && account.id !== currentId &&
      typeof account.email === "string" && typeof account.name === "string" && (account.email || account.name)
    ) : [];
    return { review, login, accounts };
  } catch {
    return null;
  }
}

export function ConsentAccountSwitch() {
  const t = useT();
  const links = useAccountLinks();
  if (!links) return null;
  const destination = links.accounts.length ? new URL(links.review) : links.login;
  if (links.accounts.length) destination.searchParams.set("chooseAccount", "1");
  return <a className={buttonVariants({ variant: "link", size: "sm", className: "px-0" })} href={destination.href}>
    {t.desktopSession.switchAccount}
  </a>;
}

/** A switch failure leaves the original identity active. Return to review explicitly. */
export function ConsentAccountChooser() {
  const t = useT();
  const error = useSearchParams()?.get("accountError");
  const links = useAccountLinks();
  return <main className="flex min-h-dvh items-center justify-center bg-muted/30 px-4 py-8">
    <section className="w-full max-w-md space-y-4 rounded-2xl border border-border bg-card p-6 text-card-foreground">
      <h1 className="text-xl font-semibold">{t.desktopSession.switchAccount}</h1>
      {error && <p role="alert" className="text-sm">{error === "reauth" ? t.workspaceSwitcher.accountSessionExpired : t.workspaceSwitcher.switchError}</p>}
      {links ? <div className="grid gap-2">
        {links.accounts.map(account => {
          const url = new URL("/api/auth/switch-account-and-return", links.login);
          url.searchParams.set("accountId", account.id);
          url.searchParams.set("next", links.review.href);
          return <a key={account.id} className={buttonVariants({ variant: "outline", className: "justify-start" })} href={url.href}>
            <span className="truncate">{account.email || account.name}</span>
          </a>;
        })}
        <a className={buttonVariants({ variant: "outline" })} href={links.login.href}>{t.workspaceSwitcher.addAnotherAccount}</a>
        <a className={buttonVariants({ variant: "ghost" })} href={links.review.href}>{t.desktopSession.cancel}</a>
      </div> : links === null && <p role="alert">{t.applicationConsent.unavailable}</p>}
    </section>
  </main>;
}
