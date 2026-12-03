// @vitest-environment jsdom
/** [COMP:app-web/crm-commercial-operations] Governance read attempts. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { getCrmGovernance, type CrmGovernance } from "@/lib/api/crm-governed";
import { I18nProvider } from "@/lib/i18n/client";
import { en } from "@/lib/i18n/dictionaries/en";
import { CrmGovernanceSettings } from "./governance-settings";

vi.mock("@/lib/api/crm-governed", async (original) => ({
  ...await original<typeof import("@/lib/api/crm-governed")>(), getCrmGovernance: vi.fn(),
}));
vi.mock("@/lib/api/departments", () => ({ fetchDepartments: async () => ({ departments: [] }) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("ignores superseded governance reads while retrying the current workspace", async () => {
  const reads = Array.from({ length: 4 }, () => Promise.withResolvers<CrmGovernance>());
  const api = vi.mocked(getCrmGovernance);
  for (const read of reads) api.mockReturnValueOnce(read.promise);
  const host = document.createElement("div");
  const root = createRoot(host);
  const render = (workspaceId: string) => act(async () => root.render(
    <I18nProvider locale="en" dict={en}><CrmGovernanceSettings workspaceId={workspaceId} canConfigure={false} /></I18nProvider>,
  ));
  const copy = en.crmPage.governed;
  try {
    for (const scope of ["a", "b", "c"]) await render(scope);
    await act(async () => reads[2].reject(new Error("offline")));
    expect(host.textContent).toContain(copy.loadFailed);
    await act(async () => host.querySelector("button")!.click());
    expect(api.mock.calls).toEqual([["a"], ["b"], ["c"], ["c"]]);
    await act(async () => reads[0].resolve({ policies: [], catalogs: [] }));
    expect(host.textContent).toContain(copy.loading);
    await act(async () => reads[3].resolve({ policies: [], catalogs: [] }));
    await act(async () => reads[1].reject(new Error("obsolete")));
    expect(host.textContent).toContain(copy.policiesTitle);
  } finally {
    await act(async () => root.unmount());
  }
});
