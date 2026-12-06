// @vitest-environment jsdom
/** [COMP:app-web/connector-tool-list] [COMP:app-web/connector-tool-governance] */
import { describe, expect, it, vi } from "vitest";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { I18nProvider } from "@/lib/i18n/client";
import { en } from "@/lib/i18n/dictionaries/en";
import type { Dictionary } from "@/lib/i18n/dictionaries";
import { ConnectorToolList, type ConnectorToolListItem } from "../connector-tool-list";
import { ConnectorToolGovernance } from "../connector-tool-governance";

const fetchPolicy = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-fetch", () => ({ authFetch: fetchPolicy }));

const dict = en as unknown as Dictionary;

function wrap(node: ReactNode): string {
  return renderToString(
    <I18nProvider locale="en" dict={dict}>
      {node}
    </I18nProvider>,
  );
}

const githubTools: ConnectorToolListItem[] = [
  { name: "githubListIssues", description: "List issues", classification: "read", currentPolicy: "allow" },
  { name: "githubCreateIssue", description: "Create a new issue", classification: "write", currentPolicy: "ask" },
];

describe("[COMP:app-web/connector-tool-list] tool policies", () => {
  it("shows one policy control per tool, including reads and writes", () => {
    const html = wrap(
      <ConnectorToolGovernance connectorId="gcal" scope="team-grant" tools={[
        { name: "googleCalendarListEvents", classification: "read", currentPolicy: "allow" },
        { name: "googleCalendarCreateEvent", classification: "write", currentPolicy: "ask" },
      ]} onPolicyChange={() => {}} />,
    );
    const view = new DOMParser().parseFromString(html, "text/html");
    expect(view.querySelectorAll("[data-tool-row]")).toHaveLength(2);
    expect(view.body.textContent).not.toContain("Granted");
    for (const row of view.querySelectorAll("[data-tool-row]")) {
      expect([...row.querySelectorAll("button:enabled")].map(button => button.textContent)).toEqual(["Allow", "Ask", "Block"]);
    }
  });

  it("shows a teammate the selected policy while keeping the connection owner’s control read-only", () => {
    const html = wrap(<ConnectorToolGovernance connectorId="github" scope="team-grant" readOnly tools={githubTools} onPolicyChange={() => {}} />);
    const view = new DOMParser().parseFromString(html, "text/html");
    expect(view.body.textContent).toContain(en.connectorToolList.connectionOwnerPolicy);
    expect(view.querySelectorAll("button:enabled")).toHaveLength(0);
    expect([...view.querySelectorAll("button[aria-pressed=true]")].map(button => button.textContent)).toEqual(["Allow", "Ask"]);
  });

  it("enforces app-level floors and read-only workspace access", () => {
    const policyRows = (readOnly: boolean) => new DOMParser().parseFromString(wrap(
      <ConnectorToolList connectorId="github" tools={githubTools.map(tool => ({ ...tool, minStrictness: "ask" }))} onPolicyChange={() => {}} policyDisabled={readOnly} />,
    ), "text/html");
    expect([...policyRows(false).querySelectorAll("button:enabled")].map(button => button.textContent)).toEqual(["Ask", "Block", "Ask", "Block"]);
    expect(policyRows(true).querySelectorAll("button:enabled")).toHaveLength(0);
  });

  describe("registry-driven tool grouping", () => {
    // renderToString escapes text nodes, so "&" in a label matches as "&amp;".
    const esc = (s: string) => s.replace(/&/g, "&amp;");
    const groupLabels = en.connectorToolList.toolGroups;

    it("renders one card per registry group for shopify, in registry order, skipping empty groups", () => {
      const tools: ConnectorToolListItem[] = [
        { name: "shopifyListProducts", classification: "read", currentPolicy: "allow" },
        { name: "shopifyGetInventoryLevels", classification: "read", currentPolicy: "allow" },
        { name: "shopifyRefundOrder", classification: "destructive", currentPolicy: "ask" },
      ];
      const html = wrap(
        <ConnectorToolList connectorId="shopify" tools={tools} onPolicyChange={() => {}} />,
      );
      const catalogIdx = html.indexOf(esc(groupLabels.catalog));
      const inventoryIdx = html.indexOf(esc(groupLabels.inventory));
      const ordersIdx = html.indexOf(esc(groupLabels.orders));
      expect(catalogIdx).toBeGreaterThan(-1);
      expect(inventoryIdx).toBeGreaterThan(catalogIdx);
      expect(ordersIdx).toBeGreaterThan(inventoryIdx);
      // Groups none of the fetched tools belong to render no card.
      expect(html).not.toContain(esc(groupLabels.finance));
      expect(html).not.toContain(esc(groupLabels.other));
    });

    it("routes tools the registry doesn't know to a trailing Other card", () => {
      const tools: ConnectorToolListItem[] = [
        { name: "shopifyListProducts", classification: "read", currentPolicy: "allow" },
        { name: "shopifyMysteryTool", classification: "unknown", currentPolicy: "ask" },
      ];
      const html = wrap(
        <ConnectorToolList connectorId="shopify" tools={tools} onPolicyChange={() => {}} />,
      );
      const otherIdx = html.indexOf(esc(groupLabels.other));
      expect(otherIdx).toBeGreaterThan(html.indexOf(esc(groupLabels.catalog)));
    });

    it("groups gdrive per service from the registry and keeps ungrouped connectors flat", () => {
      const gdriveTools: ConnectorToolListItem[] = [
        { name: "googleDocsGetContent", classification: "read", currentPolicy: "allow" },
        { name: "googleSheetsReadRange", classification: "read", currentPolicy: "allow" },
      ];
      const grouped = wrap(
        <ConnectorToolList connectorId="gdrive" tools={gdriveTools} onPolicyChange={() => {}} />,
      );
      expect(grouped).toContain(esc(groupLabels.docs));
      expect(grouped).toContain(esc(groupLabels.sheets));

      const flat = wrap(
        <ConnectorToolList connectorId="github" tools={githubTools} onPolicyChange={() => {}} />,
      );
      for (const label of Object.values(groupLabels)) {
        expect(flat).not.toContain(`>${esc(label)}</span>`);
      }
    });
  });

});

describe("[COMP:app-web/connector-tool-governance] workspace permissions", () => {
  it("uses the workspace default and requires clearance before a workspace policy can change", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.createElement("div");
    const root = createRoot(host);
    const personalSave = vi.fn();
    const render = (instanceId: string) => act(async () => root.render(
      <I18nProvider locale="en" dict={dict}>
        <ConnectorToolGovernance connectorId="gcal" scope="team-native" workspaceId="example-workspace" instanceId={instanceId}
          tools={[{ name: "googleCalendarCreateEvent", classification: "write", currentPolicy: "block", defaultPolicy: "ask" }]}
          onPolicyChange={personalSave} />
      </I18nProvider>,
    ));
    const buttons = () => [...host.querySelectorAll("button")];
    try {
      fetchPolicy.mockResolvedValueOnce({ ok: true, json: async () => ({ policies: [] }) });
      await render("primary");
      expect(buttons().find(button => button.getAttribute("aria-pressed") === "true")?.textContent).toBe("Ask");
      fetchPolicy.mockResolvedValueOnce({ ok: false, status: 403 });
      await act(async () => buttons()[0]!.click());
      expect(buttons().every(button => button.disabled)).toBe(true);
      fetchPolicy.mockResolvedValueOnce({ ok: false, status: 403 });
      await render("secondary");
      expect(buttons().every(button => button.disabled && button.getAttribute("aria-pressed") === "false")).toBe(true);
      expect(personalSave).not.toHaveBeenCalled();
      expect(fetchPolicy.mock.calls.map(call => String(call[0]).split("/api/")[1])).toEqual([
        "workspaces/example-workspace/connectors/primary/tool-policies",
        "workspaces/example-workspace/connectors/primary/tools/googleCalendarCreateEvent/policy",
        "workspaces/example-workspace/connectors/secondary/tool-policies",
      ]);
    } finally {
      await act(async () => root.unmount());
    }
  });
});
