import type { Metadata } from "next";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { isValidInternalAlias } from "@use-brian/shared/desktop-links";
import { InternalLinkHandoff } from "@/components/internal-link-handoff";
import { getServerDictionary } from "@/lib/i18n/server";
import { buildInternalLinkMetadata, internalHandoffMetadata } from "@/lib/internal-link-metadata";
import { requestPublicOrigin } from "@/lib/page-social-card";

export const dynamic = "force-dynamic";

type Props = {
  params: Promise<{ workspaceAlias: string; pageAlias?: string[] }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

async function readHandoff({ params, searchParams }: Props) {
  const [{ workspaceAlias, pageAlias = [] }, search] = await Promise.all([params, searchParams]);
  if (
    pageAlias.length > 1 ||
    !isValidInternalAlias(workspaceAlias, "workspace") ||
    (pageAlias[0] !== undefined && !isValidInternalAlias(pageAlias[0], "page")) ||
    Object.keys(search).some((key) => key !== "web" && key !== "block") ||
    (search.web !== undefined && search.web !== "1") ||
    Array.isArray(search.block)
  ) return null;
  return { workspaceAlias, pageAlias: pageAlias[0] };
}

export async function generateMetadata(props: Props): Promise<Metadata> {
  const aliases = await readHandoff(props);
  if (!aliases) return internalHandoffMetadata;
  const [h, { dict }] = await Promise.all([headers(), getServerDictionary()]);
  const origin = requestPublicOrigin(h.get("x-forwarded-proto"), h.get("x-forwarded-host") ?? h.get("host"));
  return buildInternalLinkMetadata({
    origin,
    kind: aliases.pageAlias ? "page" : "workspace",
    copy: dict.internalLinks,
    aliases,
  });
}

export default async function AliasHandoffPage(props: Props) {
  const aliases = await readHandoff(props);
  if (!aliases) notFound();
  return <InternalLinkHandoff input={{ kind: "aliases", ...aliases }} />;
}
