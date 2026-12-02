// @vitest-environment jsdom
/**
 * [COMP:app-web/slash-command-autocomplete] Visible discovery + selected mode.
 *
 * The pure test covers parsing and ranking. This DOM contract guards the UX
 * the user actually relies on: `/` produces immediate feedback while the
 * roster loads, a pick becomes an explicit command state, and dismissing that
 * state preserves the arguments already typed after the command.
 */

import { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatComposer } from "@use-brian/chat-ui";
import { I18nProvider } from "@/lib/i18n/client";
import { en } from "@/lib/i18n/dictionaries/en";
import type { Dictionary } from "@/lib/i18n/dictionaries";
import {
  SlashCommandIndicator,
  SlashCommandMenuList,
  useSlashCommands,
} from "../slash-command-autocomplete";

const { listSlashCommandsMock } = vi.hoisted(() => ({
  listSlashCommandsMock: vi.fn(),
}));

vi.mock("@/lib/api/slash-commands", () => ({
  listSlashCommands: listSlashCommandsMock,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roster = [
  {
    slug: "goal",
    name: "Goal",
    description: "Run a durable objective",
    kind: "skill" as const,
    target: {
      kind: "skill" as const,
      slug: "goal",
      name: "Goal",
      description: "Run a durable objective",
    },
  },
  {
    slug: "workflow_daily_digest",
    name: "Daily Digest",
    description: "Send the daily digest",
    kind: "workflow" as const,
    target: {
      kind: "workflow" as const,
      workflowId: "workflow-1",
      name: "Daily Digest",
      description: "Send the daily digest",
    },
  },
];

function Harness() {
  const [value, setValue] = useState("");
  const containerRef = useRef<HTMLDivElement | null>(null);
  const commands = useSlashCommands({
    enabled: true,
    workspaceId: "workspace-1",
    value,
    onChange: setValue,
    containerRef,
  });
  return (
    <div ref={containerRef}>
      <SlashCommandMenuList commands={commands} />
      <SlashCommandIndicator commands={commands} />
      <ChatComposer
        value={value}
        onChange={setValue}
        onSend={() => {}}
        onKeyDown={commands.handleKeyDown}
        highlightRanges={commands.highlightRanges}
      />
    </div>
  );
}

let root: Root | null = null;
let container: HTMLElement | null = null;

async function mount() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <I18nProvider locale="en" dict={en as unknown as Dictionary}>
        <Harness />
      </I18nProvider>,
    );
  });
}

function input(): HTMLTextAreaElement {
  return container!.querySelector<HTMLTextAreaElement>("textarea")!;
}

async function type(text: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )!.set!;
    setter.call(input(), text);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function press(key: string, isComposing = false) {
  const event = new KeyboardEvent("keydown", {
    key, isComposing, bubbles: true, cancelable: true,
  });
  await act(async () => { input().dispatchEvent(event); });
  return event;
}

beforeEach(() => {
  listSlashCommandsMock.mockReset();
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe("[COMP:app-web/slash-command-autocomplete] visible command UX", () => {
  it("opens immediately with loading feedback, then renders the roster", async () => {
    let resolveRoster!: (value: typeof roster) => void;
    listSlashCommandsMock.mockReturnValue(
      new Promise<typeof roster>((resolve) => {
        resolveRoster = resolve;
      }),
    );
    await mount();

    await type("/");
    expect(container!.querySelector('[role="listbox"]')).toBeTruthy();
    expect((await press("ArrowDown")).defaultPrevented).toBe(false);
    expect(container!.textContent).toContain("Loading commands");

    await act(async () => resolveRoster(roster));
    expect(container!.querySelectorAll('[role="option"]')).toHaveLength(2);
    expect(container!.textContent).toContain("/goal");
    expect(container!.textContent).toContain("/workflow_daily_digest");
  });

  it("keeps the lazy roster request alive while the command is typed", async () => {
    let resolveRoster!: (value: typeof roster) => void;
    listSlashCommandsMock.mockReturnValue(
      new Promise<typeof roster>((resolve) => {
        resolveRoster = resolve;
      }),
    );
    await mount();

    await type("/");
    await type("/go");
    expect(container!.textContent).toContain("Loading commands");

    await act(async () => resolveRoster(roster));
    expect(container!.querySelectorAll('[role="option"]')).toHaveLength(1);
    expect(container!.textContent).toContain("/goal");
  });

  it("shows no-match feedback instead of silently closing", async () => {
    listSlashCommandsMock.mockResolvedValue(roster);
    await mount();

    await type("/missing");
    await act(async () => {});

    expect(container!.querySelector('[role="listbox"]')).toBeTruthy();
    expect((await press("ArrowUp")).defaultPrevented).toBe(false);
    expect(container!.textContent).toContain("No matching commands");
    expect((await press("Escape")).defaultPrevented).toBe(true);
    expect(container!.querySelector('[role="listbox"]')).toBeNull();
  });

  it("leaves composing keys untouched, then navigates and confirms the slug", async () => {
    listSlashCommandsMock.mockResolvedValue(roster);
    await mount();
    await type("/");
    for (const key of ["ArrowDown", "Escape", "Enter", "Tab"]) {
      expect((await press(key, true)).defaultPrevented).toBe(false);
    }
    expect(input().value).toBe("/");
    expect(container!.querySelector('[aria-selected="true"]')?.textContent).toContain("/goal");
    expect((await press("ArrowDown")).defaultPrevented).toBe(true);
    expect((await press("Tab")).defaultPrevented).toBe(true);
    expect(input().value).toBe("/workflow_daily_digest ");
  });

  it("turns a pick into a command strip and removes only its prefix", async () => {
    listSlashCommandsMock.mockResolvedValue(roster);
    await mount();
    await type("/go");
    await act(async () => {});

    const goal = container!.querySelector<HTMLButtonElement>(
      '[role="option"][aria-label="Run /goal"]',
    )!;
    await act(async () => {
      goal.dispatchEvent(
        new MouseEvent("mousedown", { bubbles: true, cancelable: true }),
      );
    });

    expect(input().value).toBe("/goal ");
    expect(
      container!.querySelector('[data-testid="slash-command-indicator"]'),
    ).toBeTruthy();
    expect(container!.textContent).toContain("Using command");
    expect(
      container!.querySelector(".composer-command-chip")?.textContent,
    ).toBe("/goal");

    await type("/goal ship the release");
    const clear = container!.querySelector<HTMLButtonElement>(
      '[aria-label="Remove /goal command"]',
    )!;
    await act(async () => clear.click());

    expect(input().value).toBe("ship the release");
    expect(
      container!.querySelector('[data-testid="slash-command-indicator"]'),
    ).toBeNull();
  });

  it("selects and renders a generated workflow command", async () => {
    listSlashCommandsMock.mockResolvedValue(roster);
    await mount();
    await type("/workflow_daily");
    await act(async () => {});

    const workflow = container!.querySelector<HTMLButtonElement>(
      '[role="option"][aria-label="Run /workflow_daily_digest"]',
    )!;
    expect(workflow).toBeTruthy();
    expect(workflow.textContent).toContain("Daily Digest");
    await act(async () => {
      workflow.dispatchEvent(
        new MouseEvent("mousedown", { bubbles: true, cancelable: true }),
      );
    });

    expect(input().value).toBe("/workflow_daily_digest ");
    expect(
      container!.querySelector(".composer-command-chip")?.textContent,
    ).toBe("/workflow_daily_digest");
  });
});
