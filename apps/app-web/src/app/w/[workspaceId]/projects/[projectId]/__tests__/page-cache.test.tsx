// @vitest-environment jsdom
/**
 * [COMP:app-web/surface-cache-tail] The Project page paints from the surface
 * cache (instant-navigation contract N1 / N3 / N4 / N7).
 *
 * (a) A warmed `project:<wid>:<viewer>:<id>` key (+ the shared
 * `assistants:<wid>` slot) paints the page on the FIRST frame while both
 * fetches are still pending - no skeleton, no "Loading context..." sentence.
 * (b) A mark-stale repaints behind the paint: the page stays up while the
 * revalidation runs, then updates.
 */

import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({
  getProject: vi.fn(),
  authFetch: vi.fn(),
  listAssistants: vi.fn(),
  setMember: vi.fn(),
  setAssistant: vi.fn(),
  workspaceRole: "admin" as "admin" | "member",
}));

vi.mock("@/lib/api/context-scopes", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/api/context-scopes")>(),
  getContextProject: (...args: unknown[]) => api.getProject(...args),
  updateContextProject: vi.fn(),
  setContextProjectMember: api.setMember,
  setContextProjectAssistant: api.setAssistant,
  // Legacy Projects in a workspace without shared spaces: the access panel renders nothing.
  getProjectSharedCapability: async () => ({ enabled: false, canConfigure: false }),
}));
// The content panel has its own cache/router tests; this suite exercises the page bundle.
vi.mock("@/components/projects/project-content", () => ({ ProjectContent: () => <section data-testid="project-content" /> }));
vi.mock("@/lib/api/studio", () => ({
  listAssistants: (...args: unknown[]) => api.listAssistants(...args),
}));
vi.mock("@/lib/auth-fetch", () => ({ authFetch: (...args: unknown[]) => api.authFetch(...args) }));
vi.mock("@/lib/workspace-context", () => ({ useWorkspaceContext: () => ({ role: api.workspaceRole, me: { id: "me" } }) }));
vi.mock("@/lib/i18n/client", async () => ({
  useT: () => en,
  format: (await import("@/lib/i18n/format")).format,
}));
vi.mock("@/components/ui/back-button", () => ({ BackButton: () => <div data-testid="back" /> }));

import ProjectDetailPage from "../page";
import { en } from "@/lib/i18n/dictionaries/en";
import { format } from "@/lib/i18n/format";
import { assistantsCacheKey, projectDetailCacheKey } from "@/lib/surface-prefetch";
import { loadSurfaceCache, markSurfaceCacheStale, resetSurfaceCache } from "@/lib/surface-cache";
import { useSurfaceCacheInvalidation } from "@/lib/surface-cache-invalidation";
import { routeWorkspaceChange } from "@/lib/workspace-events";

const PROJECT = {
  id: "project-1",
  workspaceId: "workspace-1",
  name: "Atlas",
  normalizedName: "atlas",
  description: "Launch work",
  icon: "🚀",
  status: "active" as const,
  entityId: null,
  members: [{ userId: "user-1", role: "lead" as const, name: "Ari", email: null }],
  assistantIds: ["assistant-1"],
  aggregates: { tasks: 4, pages: 2, workflows: 1 },
};
const BUNDLE = { project: PROJECT, members: [{ userId: "user-1", userName: "Ari" }] };
const ASSISTANTS = [{ id: "assistant-1", name: "Brian", workspaceId: "workspace-1", channels: [] }];
const CANDIDATE = { userId: "user-2", userName: "Jules" };
const RESEARCH_ASSISTANT = { ...ASSISTANTS[0], id: "assistant-2", name: "Research assistant" };
const OPERATIONS_ASSISTANT = { ...ASSISTANTS[0], id: "assistant-3", name: "Operations assistant" };
const DIRECTORY = [...ASSISTANTS, RESEARCH_ASSISTANT, OPERATIONS_ASSISTANT];
const MEMBERS = [...BUNDLE.members, CANDIDATE];
const t = en.contextScope;

const KEY = projectDetailCacheKey("workspace-1", "project-1");
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const pending = () => new Promise<never>(() => {});

let root: Root | null = null;
let container: HTMLDivElement | null = null;
const params = Promise.resolve({ workspaceId: "workspace-1", projectId: "project-1" });

function ProjectWithWorkspaceEvents() {
  useSurfaceCacheInvalidation(PROJECT.workspaceId);
  return <ProjectDetailPage params={params} />;
}

async function mount() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<ProjectWithWorkspaceEvents />);
    await settle();
  });
}

const skeleton = () => container!.querySelector('[data-testid="project-skeleton"]');

function referencedLabel(element: Element) {
  return (element.getAttribute("aria-labelledby") ?? "").split(/\s+/)
    .map(id => document.getElementById(id)?.textContent?.trim()).filter(Boolean).join(" ");
}

function rosterRegion(heading: string) {
  const region = Array.from(container!.querySelectorAll("section[aria-labelledby], [role=region][aria-labelledby]"))
    .find(element => referencedLabel(element) === heading);
  expect(region).toBeDefined();
  return region!;
}

function rosterButton(region: Element, label: string) {
  return region.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
}

const openPicker = () => document.querySelector('[role="dialog"][data-open]')!;
const options = () => Array.from(openPicker()?.querySelectorAll<HTMLElement>('[role="option"]') ?? []);
function textWithoutDecorations(element: Element) {
  const label = element.cloneNode(true) as Element;
  label.querySelectorAll('[aria-hidden="true"]').forEach(decoration => decoration.remove());
  return label.textContent?.trim();
}
const optionNames = () => options().map(textWithoutDecorations);
const searchInput = () => openPicker().querySelector<HTMLInputElement>('input[role="combobox"]')!;

async function typeSearch(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function pressKey(element: HTMLElement, key: string) {
  await act(async () => {
    element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
}

beforeEach(() => {
  resetSurfaceCache();
  vi.clearAllMocks();
  api.getProject.mockImplementation(pending);
  api.authFetch.mockImplementation(pending);
  api.listAssistants.mockImplementation(pending);
  api.setMember.mockResolvedValue(undefined);
  api.setAssistant.mockResolvedValue(undefined);
  api.workspaceRole = "admin";
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe("[COMP:app-web/surface-cache-tail] Project page from the surface cache", () => {
  const departmentRosterPath = `/api/workspaces/${PROJECT.workspaceId}/projects/${PROJECT.id}/department-roster`;
  const migratedProject = { ...PROJECT, browseOnly: true, departmentName: "Engineering" };
  const participant = { userId: "department-user", name: "Lee" };
  const eligible = { userId: "candidate/user", name: null };

  it("lets a department roster manager add and remove eligible people without legacy controls", async () => {
    api.workspaceRole = "member";
    api.getProject.mockResolvedValue(migratedProject);
    let members: Array<{ userId: string; name: string | null }> = [participant];
    api.authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      const path = new URL(url, window.location.href).pathname;
      if (path === departmentRosterPath) return Response.json({ canManage: true, members, eligible: [participant, eligible] });
      if (path === `${departmentRosterPath}/candidate%2Fuser` && init?.method === "PUT") {
        members = [...members, eligible];
        return new Response(null, { status: 204 });
      }
      if (path === `${departmentRosterPath}/candidate%2Fuser` && init?.method === "DELETE") {
        members = [participant];
        return new Response(null, { status: 204 });
      }
      return Response.json({ members: MEMBERS });
    });
    await mount();
    await act(settle);

    const people = rosterRegion(t.projectDetailPeople);
    expect(people.textContent).toContain(participant.name);
    expect(container!.textContent).not.toContain(t.projectDetailAssistants);
    expect(container!.querySelector("details")).toBeNull();
    await act(async () => rosterButton(people, t.sharedProjects.addPerson)!.click());
    expect(optionNames()).toEqual([eligible.userId]);
    await act(async () => options()[0].click());
    expect(people.textContent).toContain(eligible.userId);
    const remove = rosterButton(people, format(t.projectRosterRemove, { name: eligible.userId }))!;
    await act(async () => remove.click());
    expect(people.textContent).not.toContain(eligible.userId);
    expect(api.setMember).not.toHaveBeenCalled();
  });

  it("shows a read-only department roster even to a workspace admin when the server denies management", async () => {
    api.getProject.mockResolvedValue(migratedProject);
    api.authFetch.mockImplementation(async (url: string) => new URL(url, window.location.href).pathname === departmentRosterPath
      ? Response.json({ canManage: false, members: [participant], eligible: [eligible] })
      : Response.json({ members: MEMBERS }));
    await mount();
    await act(settle);

    const people = rosterRegion(t.projectDetailPeople);
    expect(people.textContent).toContain(participant.name);
    expect(people.textContent).not.toContain(eligible.userId);
    expect(people.querySelector("button")).toBeNull();
    expect(container!.querySelector("details")).toBeNull();
  });

  it("adds and removes a person while preserving the project, scroll position and settings draft through readback", async () => {
    await loadSurfaceCache(KEY, async () => ({ project: PROJECT, members: MEMBERS }));
    await loadSurfaceCache(assistantsCacheKey(PROJECT.workspaceId), async () => ASSISTANTS);
    api.authFetch.mockImplementation(async () => Response.json({ members: MEMBERS }));
    const assigned = { ...PROJECT, members: [...PROJECT.members, { userId: CANDIDATE.userId, name: CANDIDATE.userName, email: null, role: "member" as const }] };
    let finishRead!: (project: typeof assigned) => void;
    api.getProject.mockImplementationOnce(() => new Promise<typeof assigned>(resolve => { finishRead = resolve; }));
    await mount();

    const people = rosterRegion(t.projectDetailPeople);
    const add = rosterButton(people, t.sharedProjects.addPerson)!;
    expect(add).toBeTruthy();
    expect(people.textContent).not.toContain(CANDIDATE.userName);
    const content = container!.querySelector('[data-testid="project-content"]')!;
    const scrollPanel = container!.firstElementChild as HTMLElement;
    scrollPanel.scrollTop = 236;
    const settings = container!.querySelector("details")!;
    settings.open = true;
    const description = settings.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(description, "My unsaved notes");
      description.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const dispatch = (change?: "project_member_added") => {
      const payload = { workspaceId: PROJECT.workspaceId, primitive: "workspace_config" as const, action: "update" as const, change };
      for (const { event, detail } of routeWorkspaceChange(payload)) {
        window.dispatchEvent(new CustomEvent(event, { detail }));
      }
    };
    await act(async () => add.click());
    expect(optionNames()).toEqual([CANDIDATE.userName]);
    await act(async () => options()[0].click());
    expect(api.setMember).toHaveBeenNthCalledWith(1, PROJECT.workspaceId, PROJECT.id, CANDIDATE.userId, true);
    expect(people.textContent).not.toContain(CANDIDATE.userName);
    await act(async () => dispatch("project_member_added"));
    expect(skeleton()).toBeNull();
    expect(add.isConnected).toBe(true);
    expect(content.isConnected).toBe(true);
    expect(settings.isConnected && settings.open).toBe(true);
    expect(scrollPanel.isConnected && scrollPanel.scrollTop).toBe(236);

    await act(async () => finishRead(assigned));
    const remove = rosterButton(people, format(t.projectRosterRemove, { name: CANDIDATE.userName }))!;
    expect(remove).toBeTruthy();
    expect(remove.closest("li")?.textContent).toContain(t.projectDetailMember);
    expect(remove.closest("li")?.textContent).toContain(CANDIDATE.userName);
    expect(add.disabled).toBe(true);
    expect(scrollPanel.isConnected && scrollPanel.scrollTop).toBe(236);
    expect(settings.isConnected && settings.open).toBe(true);
    expect(description.value).toBe("My unsaved notes");

    let finishRemoval!: (project: typeof PROJECT) => void;
    api.getProject.mockImplementationOnce(() => new Promise<typeof PROJECT>(resolve => { finishRemoval = resolve; }));
    await act(async () => remove.click());
    expect(api.setMember).toHaveBeenNthCalledWith(2, PROJECT.workspaceId, PROJECT.id, CANDIDATE.userId, false);
    expect(people.textContent).toContain(CANDIDATE.userName);
    await act(async () => finishRemoval(PROJECT));
    expect(people.textContent).not.toContain(CANDIDATE.userName);
    expect(add.disabled).toBe(false);
    expect(scrollPanel.isConnected && scrollPanel.scrollTop).toBe(236);
    expect(settings.isConnected && settings.open).toBe(true);
    expect(description.value).toBe("My unsaved notes");

    // A configuration change of unknown scope could revoke access during the next read.
    await act(async () => dispatch());
    expect(skeleton()).not.toBeNull();
    expect(people.isConnected).toBe(false);
  });

  it("keeps the two direct pickers independent and refreshes options on rapid reopen", async () => {
    await loadSurfaceCache(KEY, async () => ({ project: PROJECT, members: MEMBERS }));
    await loadSurfaceCache(assistantsCacheKey(PROJECT.workspaceId), async () => DIRECTORY);
    await mount();
    const people = rosterRegion(t.projectDetailPeople);
    const assistants = rosterRegion(t.projectDetailAssistants);

    expect(people.textContent).toContain("Ari");
    expect(people.textContent).not.toContain(CANDIDATE.userName);
    expect(assistants.textContent).toContain("Brian");
    expect(assistants.textContent).not.toContain(RESEARCH_ASSISTANT.name);
    expect(container!.querySelector('[role="checkbox"]')).toBeNull();

    const addPerson = rosterButton(people, t.sharedProjects.addPerson)!;
    const add = rosterButton(assistants, t.sharedProjects.addAssistant)!;
    expect(addPerson).toBeTruthy();
    expect(add).toBeTruthy();
    expect(textWithoutDecorations(addPerson)).toBe(t.projectRosterAdd);
    expect(textWithoutDecorations(add)).toBe(t.projectRosterAdd);
    expect(people.querySelector("ul")!.compareDocumentPosition(addPerson) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(assistants.querySelector("ul")!.compareDocumentPosition(add) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    await act(async () => addPerson.click());
    expect(optionNames()).toEqual([CANDIDATE.userName]);
    await typeSearch(searchInput(), "jules");
    await pressKey(searchInput(), "Escape");
    await act(async () => add.click());
    expect(optionNames()).toEqual([RESEARCH_ASSISTANT.name, OPERATIONS_ASSISTANT.name]);

    const search = searchInput();
    expect(search.value).toBe("");
    await typeSearch(search, "research");
    expect(optionNames()).toEqual([RESEARCH_ASSISTANT.name]);

    // jsdom has no CSS animations. Keep Base UI's popup mounted during its exit.
    const closingAnimation = pending();
    Object.defineProperty(search.closest('[role="dialog"]')!, "getAnimations", {
      value: () => [{ finished: closingAnimation }],
    });
    const assigned = { ...PROJECT, assistantIds: [...PROJECT.assistantIds, RESEARCH_ASSISTANT.id] };
    let finishRead!: (project: typeof assigned) => void;
    api.authFetch.mockImplementation(async () => Response.json({ members: MEMBERS }));
    api.getProject.mockImplementationOnce(() => new Promise<typeof assigned>(resolve => { finishRead = resolve; }));
    await act(async () => options()[0].click());
    expect(api.setAssistant).toHaveBeenNthCalledWith(1, PROJECT.workspaceId, PROJECT.id, RESEARCH_ASSISTANT.id, true);
    expect(assistants.textContent).not.toContain(RESEARCH_ASSISTANT.name);
    await act(async () => finishRead(assigned));
    expect(assistants.textContent).toContain(RESEARCH_ASSISTANT.name);
    expect(add.getAttribute("aria-expanded")).toBe("false");
    expect(search.isConnected).toBe(true);

    await act(async () => add.click());
    expect(searchInput()).toBe(search);
    expect(search.value).toBe("");
    expect(optionNames()).toEqual([OPERATIONS_ASSISTANT.name]);
    await typeSearch(search, "research");
    expect(options()).toEqual([]);
    await typeSearch(search, "operations");
    expect(optionNames()).toEqual([OPERATIONS_ASSISTANT.name]);
    api.getProject.mockResolvedValue({ ...PROJECT, assistantIds: DIRECTORY.map(assistant => assistant.id) });
    // Base UI accepts arrow navigation after the reopened popup's next frame.
    await act(async () => {
      search.focus();
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    });
    await pressKey(search, "ArrowDown");
    await pressKey(search, "Enter");
    expect(api.setAssistant).toHaveBeenNthCalledWith(2, PROJECT.workspaceId, PROJECT.id, OPERATIONS_ASSISTANT.id, true);
    expect(assistants.textContent).toContain(OPERATIONS_ASSISTANT.name);

    expect(add.disabled).toBe(true);
    await act(async () => add.click());
    expect(add.getAttribute("aria-expanded")).toBe("false");
    expect(api.setAssistant).toHaveBeenCalledTimes(2);

    const remove = rosterButton(assistants, format(t.projectRosterRemove, { name: RESEARCH_ASSISTANT.name }))!;
    expect(remove).toBeTruthy();
    api.getProject.mockResolvedValue({ ...PROJECT, assistantIds: [...PROJECT.assistantIds, OPERATIONS_ASSISTANT.id] });
    await act(async () => remove.click());
    expect(api.setAssistant).toHaveBeenNthCalledWith(3, PROJECT.workspaceId, PROJECT.id, RESEARCH_ASSISTANT.id, false);
    expect(assistants.textContent).toContain(ASSISTANTS[0].name);
    expect(assistants.textContent).not.toContain(RESEARCH_ASSISTANT.name);
    expect(assistants.textContent).toContain(OPERATIONS_ASSISTANT.name);
    expect(assistants.querySelector('[role="checkbox"]')).toBeNull();
    expect(people.textContent).not.toContain(CANDIDATE.userName);
    await act(async () => addPerson.click());
    expect(searchInput().value).toBe("");
    expect(optionNames()).toEqual([CANDIDATE.userName]);
    expect(api.setMember).not.toHaveBeenCalled();
  });

  it("keeps the assigned assistant visible when removal fails", async () => {
    await loadSurfaceCache(KEY, async () => BUNDLE);
    await loadSurfaceCache(assistantsCacheKey(PROJECT.workspaceId), async () => ASSISTANTS);
    api.setAssistant.mockRejectedValueOnce(new Error("Assignment could not be updated"));
    await mount();

    const assistants = rosterRegion(t.projectDetailAssistants);
    const remove = rosterButton(assistants, format(t.projectRosterRemove, { name: ASSISTANTS[0].name }))!;
    expect(remove).toBeTruthy();
    await act(async () => remove.click());
    expect(api.setAssistant).toHaveBeenCalledWith(PROJECT.workspaceId, PROJECT.id, ASSISTANTS[0].id, false);
    expect(assistants.querySelector('[role="alert"]')).not.toBeNull();
    expect(assistants.textContent).toContain(ASSISTANTS[0].name);
    expect(remove.isConnected && !remove.disabled).toBe(true);
  });

  it("allows removing people and assistants from an archived project without offering new assignments", async () => {
    const project = { ...PROJECT, status: "archived" as const };
    await loadSurfaceCache(KEY, async () => ({ ...BUNDLE, project }));
    await loadSurfaceCache(assistantsCacheKey(PROJECT.workspaceId), async () => DIRECTORY);
    await mount();

    const people = rosterRegion(t.projectDetailPeople);
    const assistants = rosterRegion(t.projectDetailAssistants);
    expect(rosterButton(people, t.sharedProjects.addPerson)).toBeNull();
    expect(rosterButton(assistants, t.sharedProjects.addAssistant)).toBeNull();
    const remove = rosterButton(assistants, format(t.projectRosterRemove, { name: ASSISTANTS[0].name }))!;
    expect(remove).toBeTruthy();
    api.getProject.mockResolvedValue({ ...project, assistantIds: [] });
    api.authFetch.mockImplementation(async () => Response.json({ members: MEMBERS }));
    await act(async () => remove.click());
    expect(api.setAssistant).toHaveBeenCalledWith(PROJECT.workspaceId, PROJECT.id, ASSISTANTS[0].id, false);
    expect(assistants.textContent).toContain(t.projectDetailEmptyAssistants);

    const removePerson = rosterButton(people, format(t.projectRosterRemove, { name: PROJECT.members[0].name }))!;
    expect(removePerson).toBeTruthy();
    api.getProject.mockResolvedValue({ ...project, members: [], assistantIds: [] });
    await act(async () => removePerson.click());
    expect(api.setMember).toHaveBeenCalledWith(PROJECT.workspaceId, PROJECT.id, PROJECT.members[0].userId, false);
    expect(people.textContent).toContain(t.projectDetailEmptyPeople);
  });

  it("paints a cold entry as the page skeleton, never the loading sentence", async () => {
    await mount();
    expect(skeleton()).not.toBeNull();
    expect(container!.textContent).not.toContain("loading");
  });

  it("first paint from warmed keys renders the project and its assistants while both fetches are pending", async () => {
    await loadSurfaceCache(KEY, async () => BUNDLE);
    await loadSurfaceCache(assistantsCacheKey("workspace-1"), async () => ASSISTANTS);
    markSurfaceCacheStale(KEY);
    await mount();
    expect(api.getProject).toHaveBeenCalledTimes(1);
    expect(skeleton()).toBeNull();
    expect(container!.textContent).toContain("Atlas");
    expect(container!.textContent).toContain("Ari");
    expect(container!.textContent).toContain("Brian");
    // The edit drafts seed from the cached row too.
    expect(container!.querySelector('input[value="Atlas"]')).toBeTruthy();
  });

  it("shows only current assignments without edit controls to read-only project viewers", async () => {
    api.workspaceRole = "member";
    await loadSurfaceCache(KEY, async () => ({ project: PROJECT, members: MEMBERS }));
    await loadSurfaceCache(assistantsCacheKey(PROJECT.workspaceId), async () => DIRECTORY);
    await mount();
    const people = rosterRegion(t.projectDetailPeople);
    const assistants = rosterRegion(t.projectDetailAssistants);
    expect(people.textContent).toContain("Ari");
    expect(people.textContent).not.toContain(CANDIDATE.userName);
    expect(assistants.textContent).toContain("Brian");
    expect(assistants.textContent).not.toContain("assistant-1");
    expect(assistants.textContent).not.toContain(RESEARCH_ASSISTANT.name);
    expect(people.querySelector("button")).toBeNull();
    expect(assistants.querySelector("button")).toBeNull();
    expect(container!.querySelector('[role="checkbox"]')).toBeNull();
  });

  it("a mark-stale repaints behind the paint: the page stays up, then updates", async () => {
    await loadSurfaceCache(KEY, async () => BUNDLE);
    await loadSurfaceCache(assistantsCacheKey("workspace-1"), async () => ASSISTANTS);
    let release: (value: typeof BUNDLE) => void = () => {};
    api.getProject.mockImplementation(
      () => new Promise<typeof PROJECT>((resolve) => { release = (bundle) => resolve(bundle.project); }),
    );
    api.authFetch.mockResolvedValue(new Response(JSON.stringify({ members: BUNDLE.members })));
    await mount();
    expect(api.getProject).not.toHaveBeenCalled();

    await act(async () => {
      markSurfaceCacheStale("project:workspace-1");
      await settle();
    });
    expect(api.getProject).toHaveBeenCalledTimes(1);
    expect(container!.textContent).toContain("Atlas");
    expect(skeleton()).toBeNull();

    await act(async () => {
      release({ ...BUNDLE, project: { ...PROJECT, name: "Atlas v2" } });
      await settle();
    });
    expect(container!.textContent).toContain("Atlas v2");
  });
});
