import "server-only";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { buildShareMetadata, fetchPublicPageFor, type PublicSource } from "@/lib/api/public-share";
import { joinSocialImageUrl, requestPublicOrigin } from "@/lib/page-social-card";
import { socialImageResponse } from "@/lib/page-social-route";
import { PublicPageView } from "./[token]/public-page-view";

type ShareSource = Exclude<PublicSource, { kind: "site" }>;

function sharePath(source: ShareSource) {
  if (source.kind === "published") return `/share/p/${encodeURIComponent(source.pageId)}`;
  const root = `/share/${encodeURIComponent(source.token)}`;
  return source.pageId === undefined ? root : `${root}/p/${encodeURIComponent(source.pageId)}`;
}

function shareRoute<P>(toSource: (params: P) => ShareSource) {
  type Context = { params: Promise<P> };
  return {
    async metadata({ params }: Context) {
      const source = toSource(await params);
      const h = await headers();
      const origin = requestPublicOrigin(h.get("x-forwarded-proto"), h.get("x-forwarded-host") ?? h.get("host"));
      const page = await fetchPublicPageFor(source);
      const path = sharePath(source);
      return buildShareMetadata(page, {
        image: joinSocialImageUrl(origin, `${path}/opengraph-image`),
        pageUrl: `${origin}${path}`,
      });
    },
    async Page({ params }: Context) {
      const source = toSource(await params);
      const initial = await fetchPublicPageFor(source);
      if (!initial) notFound();
      return <PublicPageView source={source} initial={initial} />;
    },
    async image(_request: Request, { params }: Context) {
      const source = toSource(await params);
      return socialImageResponse(() => fetchPublicPageFor(source));
    },
  };
}

export const published = shareRoute(({ pageId }: { pageId: string }) => ({ kind: "published", pageId }));
export const tokenRoot = shareRoute(({ token }: { token: string }) => ({ kind: "link", token }));
export const tokenSubpage = shareRoute(({ token, pageId }: { token: string; pageId: string }) => ({
  kind: "link", token, pageId,
}));
