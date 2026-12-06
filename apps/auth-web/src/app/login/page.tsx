import { LoginForm } from "@/components/login-form";
import { portalConfig } from "@/lib/config";
import { safeReturnUrl } from "@/lib/origins";

export const dynamic = "force-dynamic";

export default async function LoginPage({ searchParams }: {
  searchParams: Promise<{ next?: string; addAccount?: string }>;
}) {
  const config = portalConfig();
  const { next, addAccount } = await searchParams;
  const review = addAccount === "1" && typeof next === "string" ? safeReturnUrl(next, config) : null;
  return <LoginForm
    cancelUrl={review?.origin === config.appOrigin && review.pathname === "/oauth/authorize" ? review.href : undefined}
    emailEnabled={config.emailEnabled}
    oidcEnabled={config.oidcEnabled}
    oidcProviderName={config.oidc?.providerName}
  />;
}
