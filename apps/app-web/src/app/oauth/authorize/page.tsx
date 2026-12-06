"use client";
import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { ApplicationConsent } from "./application-consent";
import { WorkspaceConsent } from "./workspace-consent";
import { VerifiedEmailConsent } from "./verified-email-consent";
import { ConsentAccountChooser } from "./consent-account-switch";

function Consent() {
  const params = useSearchParams();
  if (params?.get('chooseAccount') === '1' || params?.has('accountError')) return <ConsentAccountChooser />;
  if (params?.get('email') === '1') return <VerifiedEmailConsent />;
  return params?.get('application') ? <ApplicationConsent /> : <WorkspaceConsent />; }
export default function Page() { return <Suspense><Consent /></Suspense>; }
