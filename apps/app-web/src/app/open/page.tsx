import type { Metadata } from "next";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { parseIdHandoffPath } from "@use-brian/shared/desktop-links";
import { InternalLinkHandoff } from "@/components/internal-link-handoff";
import { getServerDictionary } from "@/lib/i18n/server";
import { buildInternalLinkMetadata, internalHandoffMetadata } from "@/lib/internal-link-metadata";
import { requestPublicOrigin } from "@/lib/page-social-card";

export const dynamic = "force-dynamic";

type Props = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

async function readHandoff({ searchParams }: Props) {
  const search = await searchParams;
  if (
    typeof search.path !== "string" ||
    Object.keys(search).some((key) => key !== "path" && key !== "web" && key !== "block") ||
    (search.web !== undefined && search.web !== "1") ||
    Array.isArray(search.block)
  ) return null;
  return search.path;
}

export async function generateMetadata(props: Props): Promise<Metadata> {
  const path = await readHandoff(props);
  if (!path) return internalHandoffMetadata;
  const [h, { dict }] = await Promise.all([headers(), getServerDictionary()]);
  const origin = requestPublicOrigin(h.get("x-forwarded-proto"), h.get("x-forwarded-host") ?? h.get("host"));
  const destination = parseIdHandoffPath(path, origin);
  if (!destination) return internalHandoffMetadata;
  return buildInternalLinkMetadata({
    origin,
    kind: destination.pageId ? "page" : "workspace",
    copy: dict.internalLinks,
  });
}

export default async function IdHandoffPage(props: Props) {
  const path = await readHandoff(props);
  if (path === null) notFound();
  return <InternalLinkHandoff input={{ kind: "ids", path }} />;
}
