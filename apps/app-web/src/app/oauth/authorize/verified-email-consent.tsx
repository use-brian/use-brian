"use client";

import { ConsentAccountSwitch } from "./consent-account-switch";

import {useEffect,useState} from "react";
import {useSearchParams} from "next/navigation";
import { consentLoginUrl, consentReturnUrl } from "@/lib/consent-navigation";
import {getAccessToken} from "@/lib/auth-fetch";
import {publicRuntimeConfig} from "@/lib/runtime-public-config";
import {useT} from "@/lib/i18n/client";
import {Button} from "@/components/ui/button";

type Review = {email:string; client:string};
export function VerifiedEmailConsent() {
  const t=useT().applicationConsent;
  const req=useSearchParams()?.get("req") ?? "";
  const [review,setReview]=useState<Review>();
  const [status,setStatus]=useState<"loading"|"ready"|"saving"|"signin"|"error">("loading");
  const base=publicRuntimeConfig().apiUrl+"/api/external-services/verified-email/oauth/consent";
  useEffect(()=>{
    const abort=new AbortController(), token=getAccessToken();
    setReview(undefined); setStatus("loading");
    if(!token){setStatus("signin");return;}
    void fetch(base+"?"+new URLSearchParams({req}),{headers:{Authorization:"Bearer "+token},redirect:"error",cache:"no-store",signal:abort.signal})
      .then(async response=>{
        if(abort.signal.aborted)return;
        if(response.status===401 || response.status===403){setStatus("signin");return;}
        if(!response.ok)throw Error();
        const data:Review=await response.json();
        if(!abort.signal.aborted){setReview(data);setStatus("ready");}
      }).catch(()=>{if(!abort.signal.aborted)setStatus("error");});
    return ()=>abort.abort();
  },[req,base]);
  async function decide(decision:"allow"|"deny") {
    if(!review || status!=="ready")return;
    setStatus("saving");
    try {
      const response=await fetch(base,{method:"POST",headers:{Authorization:"Bearer "+getAccessToken(),"content-type":"application/json"},
        body:JSON.stringify({req,decision,email:review.email}),redirect:"error",cache:"no-store"});
      if(!response.ok)throw Error();
      const url=new URL((await response.json()).redirectUrl);
      if(url.protocol!=="https:" || url.origin!==review.client)throw Error();
      window.location.assign(url.href);
    } catch {setStatus("error");}
  }
  function signIn() {
    try {
      const next = consentReturnUrl(new URLSearchParams({ req, email: "1" }), window.location.origin);
      window.location.assign(consentLoginUrl(next).href);
    } catch { setStatus("error"); }
  }
  return <main className="flex min-h-dvh items-center justify-center bg-muted/30 px-4">
    <section className="w-full max-w-md space-y-4 rounded-2xl border border-border bg-card p-6">
      <h1 className="text-xl font-semibold">{t.emailConsent}</h1>
      {status==="loading" && <p role="status">{t.loading}</p>}
      {status==="error" && <p role="alert">{t.unavailable}</p>}
      {status==="signin" && <Button onClick={signIn}>{t.verifyAccount}</Button>}
      {(status==="ready" || status==="error" || status==="signin") && <ConsentAccountSwitch />}
      {review && (status==="ready" || status==="saving") && <>
        <p>{t.shareMailbox.replace("{email}",()=>review.email).replace("{app}",()=>review.client)}</p>
        <div className="flex gap-3"><Button disabled={status==="saving"} onClick={()=>void decide("allow")}>{t.allow}</Button>
          <Button variant="outline" disabled={status==="saving"} onClick={()=>void decide("deny")}>{t.deny}</Button></div>
      </>}
    </section>
  </main>;
}
