"use client";
import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { ApplicationConsent } from "./application-consent";
import { WorkspaceConsent } from "./workspace-consent";
import { VerifiedEmailConsent } from "./verified-email-consent";
function Consent() {
  const params = useSearchParams();
  if (params?.get('email') === '1') return <VerifiedEmailConsent />;
  return params?.get('application') ? <ApplicationConsent /> : <WorkspaceConsent />; }
export default function Page() { return <Suspense><Consent /></Suspense>; }
