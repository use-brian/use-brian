import { renderInternalLinkThumbnail } from "@/lib/page-social-image";

export const dynamic = "force-static";
export const dynamicParams = false;

export function generateStaticParams() {
  return [{ kind: "workspace" }, { kind: "page" }];
}

export async function GET(_request: Request, { params }: { params: Promise<{ kind: string }> }) {
  const { kind } = await params;
  if (kind !== "workspace" && kind !== "page") return new Response(null, { status: 404 });
  return renderInternalLinkThumbnail(kind);
}
