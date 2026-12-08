/** [COMP:app-web/internal-link-handoff] Anonymous metadata from handoff URLs. */

import { describe, expect, it, vi } from "vitest";
import { generateMetadata as openMetadata } from "@/app/open/page";
import { generateMetadata as aliasMetadata } from "@/app/s/[workspaceAlias]/[[...pageAlias]]/page";
import { en } from "@/lib/i18n/dictionaries/en";

vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "brain.example", "x-forwarded-proto": "https" }),
}));

vi.mock("@/lib/i18n/server", () => ({
  getServerDictionary: async () => ({ dict: en }),
}));

vi.mock("@/components/internal-link-handoff", () => ({
  InternalLinkHandoff: () => null,
}));

const workspaceAlias = "sample-studio";

describe("[COMP:app-web/internal-link-handoff] share metadata", () => {
  it.each([
    { pageAlias: undefined, title: "Sample studio", description: "Workspace link", kind: "workspace" },
    { pageAlias: ["draft-roadmap"], title: "Draft roadmap", description: "Sample studio", kind: "page" },
  ])("uses only the address labels for a $kind handoff", async ({ pageAlias, title, description, kind }) => {
    const meta = await aliasMetadata({
      params: Promise.resolve({ workspaceAlias, pageAlias }),
      searchParams: Promise.resolve({ web: "1", block: "example-block" }),
    });
    const image = { url: `https://brain.example/internal-link-preview/${kind}`, width: 256, height: 256 };
    const url = `https://brain.example/s/${[workspaceAlias, ...(pageAlias ?? [])].join("/")}`;
    expect(meta.openGraph).toMatchObject({ title, description, url, images: [image] });
    expect(meta.twitter).toMatchObject({ card: "summary", title, description, images: [image] });
    expect(meta.robots).toEqual({ index: false, follow: false });
    expect(meta.referrer).toBe("no-referrer");
    expect(JSON.stringify(meta)).not.toContain("example-block");
  });

  it("uses only a generic label when the handoff contains IDs", async () => {
    const meta = await openMetadata({ searchParams: Promise.resolve({ path: "/w/workspace-123/p/page-456" }) });
    expect(meta.openGraph).toMatchObject({ title: "Page link" });
    expect(JSON.stringify(meta)).not.toMatch(/workspace-123|page-456/);
  });

  it("suppresses previews for malformed addresses", async () => {
    const meta = await aliasMetadata({
      params: Promise.resolve({ workspaceAlias, pageAlias: ["two", "segments"] }),
      searchParams: Promise.resolve({}),
    });
    expect(meta).toMatchObject({ description: null, openGraph: null, twitter: null });
  });
});
