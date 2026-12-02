/**
 * Pure-logic tests for `lib/api/views.ts`.
 *
 * Real network is not exercised (vitest here is no-DOM unit-only — see
 * vitest.config.ts). The `renderBinding` block mocks `authFetch` to assert the
 * request the SDK *builds* (URL + method + body shape) without a transport.
 *
 * [COMP:app-web/views-sdk]
 */

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

// Mock the transport so we can assert the request `renderBinding` constructs.
// `vi.hoisted` makes the spy available inside the hoisted `vi.mock` factory.
const { authFetchMock } = vi.hoisted(() => ({ authFetchMock: vi.fn() }));
vi.mock("@/lib/auth-fetch", () => ({ authFetch: authFetchMock }));

import * as views from "../api/views";
import { offlineWriteUnavailable, type PinnedOfflineSession } from "@/lib/offline/application-write-authority";
import { publicRuntimeConfig } from "@/lib/runtime-public-config";
import { CheckSquare, FileText, Users } from "lucide-react";
import {
  daysUntilPrune,
  derivePageIcon,
  newBlockId,
  renderBinding,
} from "../api/views";

describe("[COMP:app-web/views-sdk] daysUntilPrune", () => {
  it("returns null for a null input (saved view, no prune date)", () => {
    expect(daysUntilPrune(null)).toBeNull();
  });

  it("returns null for an unparseable ISO string", () => {
    expect(daysUntilPrune("not-a-date")).toBeNull();
  });

  it("returns ~30 for a date 30 days in the future", () => {
    const target = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    const days = daysUntilPrune(target);
    expect(days).not.toBeNull();
    // Allow ±1 day for sub-millisecond drift inside the calculation.
    expect(Math.abs((days ?? 0) - 30)).toBeLessThanOrEqual(1);
  });

  it("returns 0 or 1 for 'roughly now plus a few hours'", () => {
    const target = new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString();
    const days = daysUntilPrune(target);
    expect(days).not.toBeNull();
    expect((days ?? 0) <= 1).toBe(true);
    expect((days ?? 0) >= 0).toBe(true);
  });

  it("returns negative for a past prune date", () => {
    const target = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString();
    const days = daysUntilPrune(target);
    expect(days).not.toBeNull();
    expect((days ?? 0) < 0).toBe(true);
  });
});

describe("[COMP:app-web/views-sdk] newBlockId", () => {
  it("returns a non-empty string within the 1..128 block-id bound", () => {
    const id = newBlockId();
    expect(typeof id).toBe("string");
    expect(id.length).toBeGreaterThanOrEqual(1);
    expect(id.length).toBeLessThanOrEqual(128);
  });

  it("returns a different id on successive calls (no collision risk in practice)", () => {
    const a = newBlockId();
    const b = newBlockId();
    expect(a).not.toBe(b);
  });
});

describe("[COMP:app-web/views-sdk] renderBinding", () => {
  beforeEach(() => authFetchMock.mockReset());

  it("POSTs the binding UNWRAPPED as the request body", async () => {
    authFetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ a2ui: "0.8", root: { type: "table" } }),
    });
    const binding = { entity: "contacts", viewType: "table" } as const;

    await renderBinding("ws-1", binding as never);

    expect(authFetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = authFetchMock.mock.calls[0] as [string, RequestInit];
    expect(String(url)).toContain("/api/workspaces/ws-1/views/render");
    expect(init.method).toBe("POST");
    // The route validates `req.body` AS the BindingConfig. The body must be
    // the binding itself — a `{ binding }` wrapper fails root validation and
    // surfaces as "Failed to load this data block." on every data embed.
    const sent = JSON.parse(init.body as string);
    expect(sent).toEqual(binding);
    expect(sent.binding).toBeUndefined();
  });

  it("throws when the response is not ok", async () => {
    authFetchMock.mockResolvedValue({ ok: false, status: 400 });
    await expect(
      renderBinding("ws-1", { entity: "contacts", viewType: "table" } as never),
    ).rejects.toThrow("renderBinding failed: 400");
  });
});

describe("[COMP:app-web/views-sdk] derivePageIcon", () => {
  it("a fresh placeholder draft is a generic document, not the task icon", () => {
    expect(
      derivePageIcon({
        entity: "tasks",
        viewType: "table",
        nameOrigin: "placeholder",
      }),
    ).toBe(FileText);
  });

  it("a user-renamed draft keeps the document glyph (the bug fix)", () => {
    // Regression: editing the title yourself must NOT flip the draft's icon
    // to the entity (task) glyph. A manual title doesn't make a document a
    // task table — the draft's one icon persists through the rename.
    expect(
      derivePageIcon({
        entity: "tasks",
        viewType: "table",
        nameOrigin: "user",
      }),
    ).toBe(FileText);
  });

  it("a settled auto-titled page with no emoji falls back to its entity glyph", () => {
    expect(
      derivePageIcon({ entity: "tasks", viewType: "table", nameOrigin: "auto" }),
    ).toBe(CheckSquare);
    expect(
      derivePageIcon({
        entity: "contacts",
        viewType: "table",
        nameOrigin: "auto",
      }),
    ).toBe(Users);
  });

  it("a typed view resolved without a page nameOrigin uses its entity glyph", () => {
    // e.g. a `child_page` link passes only { entity, viewType }.
    expect(derivePageIcon({ entity: "contacts", viewType: "table" })).toBe(Users);
  });
});

// Exercise the real auth wrapper: these expectations describe what reaches global
// fetch, not just the options passed to authFetch by the SDK.
describe("view request contracts", () => {
  const workspace = "/api/workspaces/w";
  const page = "/api/views/v";
  const saved = "/api/saved-views/a%2Fb";
  const template = { name: "Plan", category: "planning" as const, blocks: [] };
  const grant = { principalType: "user", principalRef: "u", role: "view" } as const;
  const move = { nestParentId: null, position: 0 };
  const generate = { subject: "Plan", requestId: "r" };
  const reply = { template, templates: [template], records: [], grants: [], members: [], groups: [] };
  const raw = 'HTTP 422: {"code":"refused"}';
  const status = "HTTP 422";
  const code = "refused";
  const cases: Array<[
    call: () => Promise<unknown>, path: string, method: string | undefined,
    body: unknown, result: unknown, failure: string,
  ]> = [
    [() => views.listCustomPageTemplates("w"),
      `${workspace}/page-templates`, undefined, undefined, reply.templates, raw],
    [() => views.getCustomPageTemplate("w", "t"),
      `${workspace}/page-templates/t`, undefined, undefined, template, raw],
    [() => views.createCustomPageTemplate("w", template),
      `${workspace}/page-templates`, "POST", template, template, raw],
    [() => views.updateCustomPageTemplate("w", "t", { icon: null }),
      `${workspace}/page-templates/t`, "PATCH", { icon: null }, template, raw],
    [() => views.deleteCustomPageTemplate("w", "t"),
      `${workspace}/page-templates/t`, "DELETE", undefined, undefined, raw],
    [() => views.listBlueprintRecords("w", "b"),
      `${workspace}/blueprints/b/records`, undefined, undefined, reply.records, raw],
    [() => views.openBlueprintRecordPage("w", "r"),
      `${workspace}/blueprint-records/r/page`, "POST", undefined, reply, raw],
    [() => views.estimateBlueprintGenerate("w", "b"),
      `${workspace}/blueprints/b/estimate`, "POST", undefined, reply, raw],
    [() => views.generateBlueprintFromBrain("w", "b", generate),
      `${workspace}/blueprints/b/generate`, "POST", generate, reply, raw],
    [() => views.listGrants("v"),
      `${page}/grants`, undefined, undefined, reply.grants, raw],
    [() => views.revokeGrant("v", "g"),
      `${page}/grants/g`, "DELETE", undefined, undefined, status],
    [() => views.listShareGrants("v"),
      `${page}/grants`, undefined, undefined, reply, raw],
    [() => views.publishPage("v", false, "comment"),
      `${page}/publish`, "POST", { indexable: false, role: "comment" }, reply, raw],
    [() => views.unpublishPage("v"),
      `${page}/unpublish`, "POST", undefined, undefined, status],
    [() => views.getSiteState("v"),
      `${page}/site`, undefined, undefined, reply, raw],
    [() => views.listWorkspaceDomains("w"),
      `${workspace}/domains`, undefined, undefined, reply, raw],
    [() => views.connectWorkspaceDomain("w", "x.test"),
      `${workspace}/domains`, "POST", { hostname: "x.test" }, reply, code],
    [() => views.checkWorkspaceDomain("w", "d"),
      `${workspace}/domains/d/check`, "POST", undefined, reply, raw],
    [() => views.removeWorkspaceDomain("w", "d"),
      `${workspace}/domains/d`, "DELETE", undefined, undefined, status],
    [() => views.setDomainDefaultPage("w", "d", null),
      `${workspace}/domains/d/default-page`, "PUT", { pageId: null }, reply, code],
    [() => views.getSubdomainSuggestion("w"),
      `${workspace}/subdomain-suggestion`, undefined, undefined, reply, code],
    [() => views.checkSubdomainAvailability("w", "a b"),
      `${workspace}/subdomain-availability?label=a%20b`, undefined, undefined, reply, code],
    [() => views.claimSubdomain("w", "x"),
      `${workspace}/subdomain`, "POST", { label: "x" }, reply, code],
    [() => views.renameSubdomain("w", "x"),
      `${workspace}/subdomain`, "PUT", { label: "x" }, reply, code],
    [() => views.releaseSubdomain("w"),
      `${workspace}/subdomain`, "DELETE", undefined, undefined, code],
    [() => views.setPageSlug("v", "d", "s"),
      `${page}/slug`, "PUT", { domainId: "d", slug: "s" }, reply, code],
    [() => views.checkSlugAvailability("v", "a/b", "a b"),
      `${page}/slug-availability?domainId=a%2Fb&slug=a%20b`, undefined, undefined, reply, raw],
    [() => views.upsertIdentityGrant("v", grant),
      `${page}/grants`, "POST", grant, undefined, status],
    [() => views.updateGrantRole("v", "g", "edit"),
      `${page}/grants/g`, "PATCH", { role: "edit" }, undefined, status],
    [() => views.listShareableMembers("v"),
      `${page}/shareable-members`, undefined, undefined, reply.members, raw],
    [() => views.listWorkspaceGroups("v"),
      `${page}/groups`, undefined, undefined, reply.groups, raw],
    [() => views.saveView("v"),
      `${page}/save`, "PATCH", undefined, reply, raw],
    [() => views.unsaveView("v"),
      `${page}/unsave`, "PATCH", undefined, reply, raw],
    [() => views.renameView("a/b", "N"),
      saved, "PATCH", { name: "N" }, reply, raw],
    [() => views.setViewIcon("a/b", null),
      saved, "PATCH", { icon: null }, reply, raw],
    [() => views.setViewClearance("a/b", "internal"),
      saved, "PATCH", { clearance: "internal" }, reply, raw],
    [() => views.setViewFullWidth("a/b", false),
      saved, "PATCH", { fullWidth: false }, reply, raw],
    [() => views.setPageLinkedRecording("a/b", null),
      "/api/saved-views/a/b", "PATCH", { linkedRecordingId: null }, reply, raw],
    [() => views.setViewBrainSync("a/b", false),
      "/api/saved-views/a/b", "PATCH", { brainSyncEnabled: false }, reply, raw],
    [() => views.createDraftOnServer({ workspaceId: "w", teamspaceId: null }),
      `${workspace}/views/draft`, "POST", { teamspaceId: null }, reply, raw],
    [() => views.commitPageCreatedEvent("v"),
      `${page}/commit-created`, "POST", {}, reply, raw],
    [() => views.reparentView("v", move),
      `${page}/reparent`, "PATCH", move, reply, raw],
  ];

  beforeEach(async () => {
    const actual = await vi.importActual<typeof import("@/lib/auth-fetch")>("@/lib/auth-fetch");
    authFetchMock.mockImplementation(actual.authFetch);
    vi.stubGlobal("document", { cookie: "access_token=test" });
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each(cases)("%# preserves the request and result for %s", async (call, path, method, body, result, failure) => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    vi.stubGlobal("fetch", fetch);
    fetch.mockResolvedValueOnce(Response.json(reply));
    expect(await call()).toEqual(result);
    fetch.mockResolvedValueOnce(Response.json({ code: "refused" }, { status: 422 }));
    await expect(call()).rejects.toMatchObject({ name: "Error", message: failure });
    const headers = new Headers({
      authorization: "Bearer test",
      "x-client-timezone": Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
    if (body !== undefined) headers.set("content-type", "application/json");
    const expected = [publicRuntimeConfig().apiUrl + path, {
      ...(method ? { method } : {}),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      headers: Object.fromEntries(headers),
      credentials: undefined,
    }];
    const calls = fetch.mock.calls.map(([url, init]) => [url, {
      ...init,
      headers: Object.fromEntries(new Headers(init?.headers)),
    }]);
    expect(calls).toStrictEqual([expected, expected]);
  });
});


describe("pinned saved-view metadata", () => {
  const patch = (session: PinnedOfflineSession) => views.setViewIcon("a/b", null, session);
  const authority = { viewerId: "u", workspaceId: "w", applicationId: "native", apiOrigin: "https://example.test" } as const;
  const view = { id: "a/b", workspaceId: "w" };
  const session = { authority, assertCurrent: vi.fn(), request: vi.fn(), bearer: vi.fn() };

  beforeEach(() => vi.clearAllMocks());

  it("uses the pinned relative path and rechecks the session before returning metadata", async () => {
    session.request.mockResolvedValueOnce(Response.json(view));
    await expect(patch(session)).resolves.toEqual(view);
    expect(session.request).toHaveBeenCalledWith("/api/saved-views/a%2Fb", {
      method: "PATCH", headers: { "content-type": "application/json" }, body: '{"icon":null}',
    });
    expect(session.assertCurrent).toHaveBeenCalledOnce();
    expect(authFetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [201, view, false],
    [422, { code: "refused" }, false],
    [200, { ...view, id: "other" }, true],
    [200, { ...view, workspaceId: "other" }, true],
  ] as const)("rejects status %i or mismatched metadata %j", async (status, data, parsed) => {
    session.request.mockResolvedValueOnce(Response.json(data, { status }));
    await expect(patch(session)).rejects.toEqual(offlineWriteUnavailable());
    expect(session.assertCurrent).toHaveBeenCalledTimes(parsed ? 1 : 0);
  });
});

describe("view error body fallbacks", () => {
  it.each(["not JSON", "{}", "null"])("falls back to status for domain error body %j", async body => {
    authFetchMock.mockResolvedValueOnce(new Response(body, { status: 409 }));
    await expect(views.releaseSubdomain("w")).rejects.toEqual(new Error("HTTP 409"));
  });

  it.each([403, 409])("preserves the status-only error for an unrecognized publish review (%i)", async status => {
    authFetchMock.mockResolvedValueOnce(Response.json({ code: "other" }, { status }));
    await expect(views.publishPage("v", false)).rejects.toEqual(new Error(`HTTP ${status}`));
  });
});
