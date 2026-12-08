import type { Metadata } from "next";
import { buildAliasInternalLink, type InternalAliasKind } from "@use-brian/shared/desktop-links";
import type { Dictionary } from "@/lib/i18n/dictionaries";
import { joinSocialImageUrl, SOCIAL_IMAGE_SIZE } from "@/lib/page-social-card";

export const internalHandoffMetadata: Metadata = {
  description: null,
  openGraph: null,
  twitter: null,
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

function aliasLabel(alias: string): string {
  const label = alias.replaceAll("-", " ");
  return label.charAt(0).toUpperCase() + label.slice(1);
}

/** Uses only the validated URL and localized link-type labels. */
export function buildInternalLinkMetadata({
  origin,
  kind,
  copy,
  aliases,
}: {
  origin: string;
  kind: InternalAliasKind;
  copy: Dictionary["internalLinks"];
  aliases?: { workspaceAlias: string; pageAlias?: string };
}): Metadata {
  const label = kind === "workspace" ? copy.workspaceLink : copy.pageLink;
  const alias = aliases?.pageAlias ?? aliases?.workspaceAlias;
  const title = alias ? aliasLabel(alias) : label;
  let description = copy.handoffDescription;
  if (aliases) description = aliases.pageAlias ? aliasLabel(aliases.workspaceAlias) : label;
  const url = aliases ? buildAliasInternalLink({ appOrigin: origin, ...aliases }) : undefined;
  const image = {
    url: joinSocialImageUrl(origin, `/internal-link-preview/${kind}`),
    ...SOCIAL_IMAGE_SIZE,
    alt: label,
  };
  return {
    ...internalHandoffMetadata,
    title,
    description,
    openGraph: { type: "website", title, description, url, images: [image] },
    twitter: { card: "summary", title, description, images: [image] },
  };
}
