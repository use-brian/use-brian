import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/lib/i18n/client";
import { en } from "@/lib/i18n/dictionaries/en";
import { EmptyChatAssistants } from "../empty-chat-assistants";

const workspace = vi.hoisted(() => ({ workspaceId: "example", role: "member", clearance: "internal" }));
vi.mock("@/lib/workspace-context", () => ({ useWorkspaceContext: () => workspace }));

function render(role: string, workspaceId = "example") {
  workspace.role = role;
  return renderToStaticMarkup(<I18nProvider locale="en" dict={en}>
    <EmptyChatAssistants workspaceId={workspaceId} onCreated={() => {}} />
  </I18nProvider>);
}

describe("[COMP:app-web/chat-surface] empty assistant roster", () => {
  it("directs an internal member to a workspace admin", () => {
    const html = render("member");
    expect(html).toContain("your internal clearance");
    expect(html).toContain("/w/example/organization?section=people");
    expect(html).not.toContain("<button");
  });

  it.each(["owner", "admin"])("offers workspace assistant creation to a %s", (role) => {
    expect(render(role)).toContain(en.studioPage.assistants.createTitle);
  });

  it("does not borrow creation authority when switching workspaces", () => {
    expect(render("admin", "another-workspace")).toBe("");
  });
});
