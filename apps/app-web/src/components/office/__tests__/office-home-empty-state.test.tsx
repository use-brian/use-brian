import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nProvider } from "@/lib/i18n/client";
import { en } from "@/lib/i18n/dictionaries/en";

const state = vi.hoisted(() => ({ query: "", data: [] as unknown[] | null, error: undefined as Error | undefined }));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(state.query),
  usePathname: () => "/w/w/office/templates",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock("@/lib/workspace-context", () => ({ useOptionalWorkspaceContext: () => null }));
vi.mock("@/lib/office/surface-cache", () => ({ useOfficeMetadataResource: () => ({ data: state.data, error: state.error, refresh: vi.fn(), revalidating: false }) }));
// Global creation controls are not the empty-state onboarding controls under test.
vi.mock("../office-topbar", () => ({ OfficeTopbar: () => null }));
vi.mock("../office-card-preview", () => ({ OfficeCardPreview: () => null }));
vi.mock("../published-template-viewer", () => ({ PublishedTemplateViewer: () => null }));
import { OfficeHome } from "../office-home";
import { OfficeTemplateLibrary } from "../template-library";

function paint(kind: "files" | "templates") {
  return renderToStaticMarkup(<I18nProvider locale="en" dict={en}>{kind === "files" ? <OfficeHome workspaceId="w" /> : <OfficeTemplateLibrary workspaceId="w" />}</I18nProvider>);
}
const title = "Trash is empty";
const help = "Deleted items appear here until they are restored or permanently deleted.";

describe("Office library empty states", () => {
  beforeEach(() => { state.query = ""; state.data = []; state.error = undefined; });

  it("explains empty artifact Trash after the restored items leave the collection, without creation onboarding", () => {
    state.query = "view=trash";
    const html = paint("files");
    expect(html).toContain(title);
    expect(html).toContain(help);
    expect(html).not.toContain(en.office.emptyTitle);
    expect(html).not.toContain(en.office.emptyBody);
    expect(html).not.toContain(en.office.firstArtifactEmptyTitle);
    expect(html).not.toContain(en.office.browseTemplates);
  });

  it("explains empty template Trash even when restored templates remain in the active collection, without Upload/Generate onboarding", () => {
    state.query = "view=trash";
    state.data = [{ id: "restored-a", lifecycleState: "draft" }, { id: "restored-b", lifecycleState: "admitted" }];
    const html = paint("templates");
    expect(html).toContain(title);
    expect(html).toContain(help);
    expect(html).not.toContain(en.office.noTemplates);
    expect(html).not.toContain(en.office.templateEmptyBody);
    expect(html).not.toContain(en.office.uploadTemplateAction);
    expect(html).not.toContain(en.office.generateTemplateAction);
  });

  it("retains first-artifact onboarding in the active file library", () => {
    const html = paint("files");
    expect(html).toContain(en.office.firstArtifactEmptyTitle);
    expect(html).toContain(en.office.firstArtifactEmptyBody);
    expect(html).toContain(en.office.browseTemplates);
    expect(html).not.toContain(title);
  });

  it("retains Upload/Generate onboarding in the active template library", () => {
    const html = paint("templates");
    expect(html).toContain(en.office.noTemplates);
    expect(html).toContain(en.office.templateEmptyBody);
    expect(html).toContain(en.office.uploadTemplateAction);
    expect(html).toContain(en.office.generateTemplateAction);
    expect(html).not.toContain(title);
  });

  it("preserves the existing filtered active-file no-match state", () => {
    state.query = "family=document";
    const html = paint("files");
    expect(html).toContain(en.office.emptyTitle);
    expect(html).toContain(en.office.emptyBody);
    expect(html).not.toContain(en.office.firstArtifactEmptyTitle);
    expect(html).not.toContain(title);
  });

  it.each(["files", "templates"] as const)("does not replace %s Trash loading or errors with an empty state", kind => {
    state.query = "view=trash"; state.data = null;
    const loading = paint(kind);
    expect(loading).not.toContain(title);
    expect(loading).not.toContain(en.office.loadFailed);
    expect(loading).toContain('class="skeleton ');
    state.error = new Error("unavailable");
    const failed = paint(kind);
    expect(failed).toContain(en.office.loadFailed);
    expect(failed).not.toContain(title);
  });
});
