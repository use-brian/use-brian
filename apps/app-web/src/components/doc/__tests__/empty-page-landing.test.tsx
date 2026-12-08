/**
 * [COMP:app-web/empty-page-landing] Default-viewer landing — chatter +
 * recents cards, and the chat-seed event bus that wires the chatter to the
 * chat.
 *
 * vitest in app-web is node-only (no jsdom): components are mounted via
 * `renderToString` and asserted against the static markup, matching
 * `mobile-chat-drawer.test.tsx`. The click → `requestChatSeed` path is
 * covered separately against a stubbed `window`.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToString } from "react-dom/server";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { I18nProvider } from "@/lib/i18n/client";
import { en } from "@/lib/i18n/dictionaries/en";
import type { Dictionary } from "@/lib/i18n/dictionaries";
import type { ViewListRow } from "@/lib/api/views";
import { EmptyPageLanding } from "../empty-page-landing";
import { CHAT_SEED_EVENT, requestChatSeed } from "@/lib/chat-seed";
import { createConversationController } from "@/lib/chat/conversation-controller";
import { SCOPE, TURN_A, fakeScheduler, fakeTransport, settle } from "@/lib/chat/__tests__/conversation-fakes";

const dict = en as unknown as Dictionary;
const landingSource = readFileSync(
  fileURLToPath(new URL("../empty-page-landing.tsx", import.meta.url)),
  "utf8",
);

function wrap(node: React.ReactNode): string {
  return renderToString(
    <I18nProvider locale="en" dict={dict}>
      {node}
    </I18nProvider>,
  );
}

function row(over: Partial<ViewListRow> & Pick<ViewListRow, "id" | "name">): ViewListRow {
  return {
    workspaceId: "ws_1",
    description: null,
    entity: "tasks",
    viewType: "table",
    state: "saved",
    updatedAt: "2026-05-01T00:00:00.000Z",
    nestParentId: null,
    position: 0,
    icon: null,
    teamspaceId: null,
    nameOrigin: "user",
    ...over,
    projectId: over.projectId ?? null,
  };
}

describe("[COMP:app-web/empty-page-landing] Landing chatter + recents", () => {
  it("keeps setup after the composer in reading order and hides it when setup is complete", () => {
    const view = (incomplete: boolean) => wrap(
      <EmptyPageLanding workspaceId="ws_1" cards={[]} onOpenCard={() => {}}
        onSubmitPrompt={() => {}} onStartBlank={() => {}} studioSetupIncomplete={incomplete} />,
    );
    const html = view(true);
    expect(html.indexOf("<textarea")).toBeLessThan(html.indexOf("<aside"));
    expect(html).toContain(dict.docPage.setupChecklist.title);
    expect(html).toContain('/w/ws_1/studio/connectors');
    expect(html).toContain('/w/ws_1/studio/assistants');
    expect(html).toContain('/w/ws_1/studio/skills');
    expect(view(false)).not.toContain(dict.docPage.setupChecklist.title);
  });

  it("renders the chatter heading, subtitle, placeholder, and send label", () => {
    const html = wrap(<EmptyPageLanding workspaceId="ws_1" cards={[]} onOpenCard={() => {}} onSubmitPrompt={() => {}} onStartBlank={() => {}} />);
    expect(html).toContain(dict.docPage.landing.title);
    expect(html).toContain(dict.docPage.landing.subtitle);
    expect(html).toMatch(/placeholder="e\.g\. A board of open deals by stage"/);
    expect(html).toContain(dict.docPage.landing.send);
  });

  it("renders the starter-prompt chips", () => {
    const html = wrap(<EmptyPageLanding workspaceId="ws_1" cards={[]} onOpenCard={() => {}} onSubmitPrompt={() => {}} onStartBlank={() => {}} />);
    for (const s of dict.docPage.landing.suggestions) {
      expect(html).toContain(s);
    }
  });

  it("renders the file-attach affordance (paperclip button + hidden input)", () => {
    const html = wrap(<EmptyPageLanding workspaceId="ws_1" cards={[]} onOpenCard={() => {}} onSubmitPrompt={() => {}} onStartBlank={() => {}} />);
    // The paperclip button carries the shared attachments aria-label, and the
    // hidden multi-file input backs it.
    expect(html).toContain(`aria-label="${dict.attachments.attach}"`);
    expect(html).toMatch(/type="file"[^>]*multiple/);
  });

  it("stages routed media and carries its id instead of starting processing", () => {
    expect(landingSource).toContain("const staged = await rec.stage(file)");
    expect(landingSource).toContain(
      "attachedRecordingIds: pendingRecordings.map",
    );
    expect(landingSource).not.toContain("await rec.run(file)");
  });

  it("renders the 'start with a blank page' escape hatch button", () => {
    const html = wrap(<EmptyPageLanding workspaceId="ws_1" cards={[]} onOpenCard={() => {}} onSubmitPrompt={() => {}} onStartBlank={() => {}} />);
    // The quiet text button below the composer that skips the AI prompt and
    // opens an empty editor (wired to the shell's blank-draft path).
    expect(html).toContain(dict.docPage.landing.startBlank);
  });

  it("keeps research automatic without a composer toggle", () => {
    const html = wrap(<EmptyPageLanding workspaceId="ws_1" cards={[]} onOpenCard={() => {}} onSubmitPrompt={() => {}} onStartBlank={() => {}} />);
    expect(html).not.toContain(dict.chat.research);
  });

  it("gives the composer textarea the auto-grow cap + overflow (always shows full context)", () => {
    // The shared ChatComposer auto-grows the textarea; the landing's job is only
    // to set a sensible cap so a multi-line "what do you want to see?" prompt
    // stays fully visible (no top-clipping) and scrolls past the cap rather than
    // earlier. Guards against regressing to the old clip-too-early 160px / a
    // missing overflow class. Matches the floating dock's composer.
    const html = wrap(<EmptyPageLanding workspaceId="ws_1" cards={[]} onOpenCard={() => {}} onSubmitPrompt={() => {}} onStartBlank={() => {}} />);
    expect(html).toContain("max-h-[240px]");
    expect(html).toContain("overflow-y-auto");
    expect(html).toContain("resize-none");
    expect(html).not.toContain("max-h-[160px]");
  });

  it("renders each recent page as a card and shows the recents heading", () => {
    const html = wrap(
      <EmptyPageLanding
        workspaceId="ws_1"
        cards={[row({ id: "v1", name: "Q2 pipeline" }), row({ id: "v2", name: "Hiring" })]}
        onOpenCard={() => {}}
        onSubmitPrompt={() => {}} onStartBlank={() => {}}
      />,
    );
    expect(html).toContain(dict.docPage.landing.recentsTitle);
    expect(html).toContain("Q2 pipeline");
    expect(html).toContain("Hiring");
  });

  it("hides the recents section entirely when there are no cards", () => {
    const html = wrap(<EmptyPageLanding workspaceId="ws_1" cards={[]} onOpenCard={() => {}} onSubmitPrompt={() => {}} onStartBlank={() => {}} />);
    expect(html).not.toContain(dict.docPage.landing.recentsTitle);
  });

  it("falls back to the Untitled label for an empty page name", () => {
    const html = wrap(
      <EmptyPageLanding workspaceId="ws_1" cards={[row({ id: "v1", name: "   " })]} onOpenCard={() => {}} onSubmitPrompt={() => {}} onStartBlank={() => {}} />,
    );
    expect(html).toContain(dict.docPage.breadcrumbUntitled);
  });

  it("uses the page's emoji icon when set", () => {
    const html = wrap(
      <EmptyPageLanding workspaceId="ws_1" cards={[row({ id: "v1", name: "Deals", icon: "🤝" })]} onOpenCard={() => {}} onSubmitPrompt={() => {}} onStartBlank={() => {}} />,
    );
    expect(html).toContain("🤝");
  });
});

describe("[COMP:app-web/empty-page-landing] chat-seed bus", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("dispatches a CHAT_SEED_EVENT carrying staged attachment ids", () => {
    const dispatch = vi.fn();
    vi.stubGlobal("window", { dispatchEvent: dispatch });
    vi.stubGlobal(
      "CustomEvent",
      class {
        type: string;
        detail: unknown;
        constructor(type: string, init?: { detail?: unknown }) {
          this.type = type;
          this.detail = init?.detail;
        }
      },
    );

    requestChatSeed({
      prefill: "make me a board",
      autoSend: true,
      fileIds: ["file-1"],
      attachedRecordingIds: ["recording-1"],
    });

    expect(dispatch).toHaveBeenCalledTimes(1);
    const evt = dispatch.mock.calls[0][0] as {
      type: string;
      detail: {
        prefill: string;
        autoSend?: boolean;
        fileIds?: string[];
        attachedRecordingIds?: string[];
      };
    };
    expect(evt.type).toBe(CHAT_SEED_EVENT);
    expect(evt.detail).toEqual({
      prefill: "make me a board",
      autoSend: true,
      fileIds: ["file-1"],
      attachedRecordingIds: ["recording-1"],
    });
  });

  it("dispatches an attachment-only seed so chat can clarify intent", () => {
    const dispatch = vi.fn();
    vi.stubGlobal("window", { dispatchEvent: dispatch });
    vi.stubGlobal(
      "CustomEvent",
      class {
        type: string;
        detail: unknown;
        constructor(type: string, init?: { detail?: unknown }) {
          this.type = type;
          this.detail = init?.detail;
        }
      },
    );

    requestChatSeed({ prefill: "", attachedRecordingIds: ["recording-1"] });

    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0][0]).toMatchObject({
      type: CHAT_SEED_EVENT,
      detail: { prefill: "", attachedRecordingIds: ["recording-1"] },
    });
  });

  it("drops a blank seed without attachments", () => {
    const dispatch = vi.fn();
    vi.stubGlobal("window", { dispatchEvent: dispatch });
    requestChatSeed({ prefill: "   " });
    expect(dispatch).not.toHaveBeenCalled();
  });
});

describe("[COMP:app-web/empty-page-landing] Draft-assistant picker", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const floatingChatSource = readFileSync(
    fileURLToPath(
      new URL("../../chrome/floating-chat.tsx", import.meta.url),
    ),
    "utf8",
  );
  // Restored-row mapping (`mapSessionRows`) moved to the shared bubble module.
  const chatMessageBubbleSource = readFileSync(
    fileURLToPath(
      new URL("../../chrome/chat-message-bubble.tsx", import.meta.url),
    ),
    "utf8",
  );

  it("hides the picker until the roster resolves (SSR renders no chip)", () => {
    // The roster loads in an effect, so SSR (and hydration) always see an
    // empty list — the picker must gate on roster length > 1 to degrade to
    // no control, the dock switcher's single-option rule.
    const html = wrap(
      <EmptyPageLanding workspaceId="ws_1" cards={[]} onOpenCard={() => {}} onSubmitPrompt={() => {}} onStartBlank={() => {}} />,
    );
    expect(html).not.toContain(dict.docPage.landing.assistantTitle);
    expect(landingSource).toContain("assistants.length > 1 && draftAssistant");
  });

  it("defaults through the shared active-assistant lib and repairs via the roster", () => {
    // The landing must read the SAME persisted key the dock switcher writes
    // (lib/active-assistant.ts) and resolve it repair-only against the
    // roster — never invent a second selection store.
    expect(landingSource).toContain("readActiveAssistantId(workspaceId)");
    expect(landingSource).toContain("resolveDraftAssistantId({");
    expect(landingSource).not.toContain("localStorage");
  });

  it("keeps the roster fresh via the workspace event spine", () => {
    expect(landingSource).toContain("useChatAssistantRoster(workspaceId)");
  });

  it("carries the pick into the build options", () => {
    expect(landingSource).toContain(
      "...(draftAssistantId ? { assistantId: draftAssistantId } : {})",
    );
  });

  it("rides the chat-seed to the dock", () => {
    const dispatch = vi.fn();
    vi.stubGlobal("window", { dispatchEvent: dispatch });
    vi.stubGlobal(
      "CustomEvent",
      class {
        type: string;
        detail: unknown;
        constructor(type: string, init?: { detail?: unknown }) {
          this.type = type;
          this.detail = init?.detail;
        }
      },
    );
    requestChatSeed({ prefill: "make me a board", assistantId: "a_sales" });
    expect(dispatch.mock.calls[0][0]).toMatchObject({
      type: CHAT_SEED_EVENT,
      detail: { prefill: "make me a board", assistantId: "a_sales" },
    });
  });

  it("the dock re-addresses a seeded pick per-turn — never a thread reset", () => {
    // The doc thread is per-turn addressable (chat-app.md → "Choosing an
    // assistant" → the doc-dock bullet): a seeded pick persists the choice,
    // updates the selection, and overrides the send (the switched state
    // hasn't settled in-closure) — inside the SAME conversation. Resetting
    // here would throw away the drafting context the feature exists to keep.
    expect(floatingChatSource).toContain(
      "writeActiveAssistantId(workspaceId, seedAssistantId)",
    );
    expect(floatingChatSource).toContain(
      "...(seedAssistantId ? { assistantId: seedAssistantId } : {})",
    );
    expect(floatingChatSource).toContain(
      "override?.assistantId ?? selectedAssistantId",
    );
    // The manual switcher resets only OFF the doc surface; the doc branch
    // keeps the thread.
    // Off doc, a switch resets and resumes that assistant's latest thread (M5Q-20 keeps it resumable).
    expect(floatingChatSource).toContain("if (!isDocOrigin) resetThread({ resume: true });");
  });

  it("the dock resumes the doc thread surface-scoped, not per-assistant", () => {
    // With per-turn addressing the thread's BOUND assistant is just whoever
    // founded it — a reload must re-attach the latest doc thread regardless
    // of the current pick (`GET /api/sessions?scope=workspace`), or a switch
    // followed by a reload would strand the conversation.
    expect(floatingChatSource).toContain('? { scope: "workspace" as const }');
  });

  it("assistant replies carry their answering voice for mixed-voice threads", async () => {
    // Restored rows keep the persisted `sender_assistant_id` stamp; live
    // turns send the addressed assistant (the seed's pick over the
    // switcher's selection), and the shared conversation controller stamps
    // it on the committed reply — so per-reply avatars stay truthful once
    // two assistants have answered in one thread.
    expect(floatingChatSource).toContain(
      "assistantId: override?.assistantId ?? selectedAssistantId",
    );
    const net = fakeTransport();
    const clock = fakeScheduler();
    const controller = createConversationController({ scope: SCOPE, sessionId: "s-doc", transport: net.transport, scheduler: clock.scheduler });
    controller.attach("dock-1", { profile: "dock", pendingProbe: false });
    for (const follow of net.follows) follow.sse?.close();
    const sent = controller.send({ presentationId: "dock-1", text: "make me a board", assistantId: "a_sales" });
    await settle();
    const { body, sse } = net.lastChat();
    expect(body.assistantId).toBe("a_sales");
    sse.send("session", { sessionId: "s-doc", turnId: TURN_A });
    sse.send("text_delta", { text: "Board ready." });
    sse.send("assistant_message_saved", { id: "m-1" });
    sse.send("done", { turnId: TURN_A });
    sse.close();
    expect(await sent).toBe("completed");
    expect(controller.getSnapshot().transcript.messages.at(-1)).toMatchObject({
      id: "m-1",
      senderAssistantId: "a_sales",
    });
    expect(chatMessageBubbleSource).toContain(
      "{ senderAssistantId: m.senderAssistantId }",
    );
  });
});
