// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";
const viewer = vi.hoisted(() => ({ id: "person" }));
vi.mock("@/lib/user", () => ({ getUserInfo: () => viewer }));
import {
  CHAT_HANDOFF_TTL_MS,
  isPendingChatHandoffFresh,
  parsePendingChatHandoff,
  personalChatHandoffPath,
  resolveChatHandoffAction,
  stashChatHandoff,
  takeChatHandoff,
  type PendingChatHandoff,
} from "@/lib/chat-handoff";

const base: PendingChatHandoff = {
  workspaceId: "workspace-1",
  assistantId: "assistant-2",
  text: "Help me plan tomorrow",
  ts: 10_000,
};

describe("[COMP:app-web/chat-handoff] Home to Personal chat handoff", () => {
  beforeEach(() => {
    viewer.id = "person";
    window.sessionStorage.clear();
    takeChatHandoff(base.workspaceId, base.ts);
  });

  it("never consumes another account's prompt or unowned legacy media", () => {
    const payload = { ...base, fileIds: ["file"], attachedRecordingIds: ["recording"] };
    const requestId = stashChatHandoff(payload);
    window.sessionStorage.setItem(`sidan:chat-handoff:${base.workspaceId}`, JSON.stringify(payload));
    viewer.id = "other";
    expect(takeChatHandoff(base.workspaceId, base.ts)).toBeNull();
    viewer.id = "";
    expect(stashChatHandoff(payload)).toBeNull();
    viewer.id = "person";
    expect(takeChatHandoff(base.workspaceId, base.ts)).toEqual({ ...payload, requestId });
    expect(takeChatHandoff(base.workspaceId, base.ts)).toBeNull();
  });

  it("clears pending media and prompts on sign-out without clearing unrelated session data", () => {
    sessionStorage.setItem("unrelated", "keep");
    stashChatHandoff({ ...base, fileIds: ["file"] });
    window.dispatchEvent(new Event("brian:local-data-cleared"));
    expect(takeChatHandoff(base.workspaceId, base.ts)).toBeNull();
    expect(sessionStorage.getItem("unrelated")).toBe("keep");
  });

  it("preserves a project-scoped editable draft through storage", () => {
    const payload={...base,contextProjectId:"project-1",draftOnly:true};
    const requestId=stashChatHandoff(payload);
    expect(takeChatHandoff(base.workspaceId,base.ts)).toEqual({...payload,requestId});
    expect(parsePendingChatHandoff(JSON.stringify({...payload,contextProjectId:42,draftOnly:"true"})))
      .toEqual(base);
  });

  it("accepts empty drafts for folder compose but never empty automatic sends", () => {
    const payload = { ...base, text: "", draftOnly: true, contextProjectId: "project-1" };
    const requestId = stashChatHandoff(payload);
    expect(takeChatHandoff(base.workspaceId, base.ts)).toEqual({ ...payload, requestId });
    expect(parsePendingChatHandoff(JSON.stringify({ ...payload, draftOnly: false }))).toBeNull();
    expect(parsePendingChatHandoff(JSON.stringify({ ...payload, draftOnly: "true" }))).toBeNull();
  });

  it("parses a valid payload and trims its prompt", () => {
    expect(
      parsePendingChatHandoff(JSON.stringify({ ...base, text: "  Ask Brian  " })),
    ).toEqual({ ...base, text: "Ask Brian" });
  });

  it("carries the Pages landing's research flag and attachments", () => {
    expect(
      parsePendingChatHandoff(
        JSON.stringify({
          ...base,
          researchMode: true,
          fileIds: ["file-1", 7, ""],
          attachedRecordingIds: ["rec-1"],
        }),
      ),
    ).toEqual({
      ...base,
      researchMode: true,
      fileIds: ["file-1"],
      attachedRecordingIds: ["rec-1"],
    });
  });

  it("accepts an attachment-only payload with no prompt text", () => {
    expect(
      parsePendingChatHandoff(
        JSON.stringify({ ...base, text: "  ", fileIds: ["file-1"] }),
      ),
    ).toEqual({ ...base, text: "", fileIds: ["file-1"] });
  });

  it("rejects malformed or empty payloads", () => {
    expect(parsePendingChatHandoff(null)).toBeNull();
    expect(parsePendingChatHandoff("not json")).toBeNull();
    expect(
      parsePendingChatHandoff(JSON.stringify({ ...base, text: "  " })),
    ).toBeNull();
    expect(
      parsePendingChatHandoff(JSON.stringify({ ...base, ts: "now" })),
    ).toBeNull();
  });

  it("is workspace-scoped, fresh for three minutes, and rejects future dates", () => {
    expect(isPendingChatHandoffFresh(base, base.workspaceId, base.ts)).toBe(true);
    expect(
      isPendingChatHandoffFresh(
        base,
        base.workspaceId,
        base.ts + CHAT_HANDOFF_TTL_MS - 1,
      ),
    ).toBe(true);
    expect(
      isPendingChatHandoffFresh(
        base,
        base.workspaceId,
        base.ts + CHAT_HANDOFF_TTL_MS,
      ),
    ).toBe(false);
    expect(isPendingChatHandoffFresh(base, "workspace-2", base.ts)).toBe(false);
    expect(isPendingChatHandoffFresh(base, base.workspaceId, base.ts - 1)).toBe(false);
  });

  it("is single-consume and keeps the prompt out of the destination URL", () => {
    const requestId = stashChatHandoff(base);
    expect(takeChatHandoff(base.workspaceId, base.ts)).toEqual({ ...base, requestId });
    expect(takeChatHandoff(base.workspaceId, base.ts)).toBeNull();
    expect(personalChatHandoffPath(base.workspaceId, base.assistantId)).toBe(
      "/w/workspace-1/chat?v=personal&assistant=assistant-2",
    );
  });

  it("waits for the selected assistant, sends only to an exact match, and preserves invalid targets", () => {
    const common = {
      handoff: base,
      assistantIds: ["assistant-1", "assistant-2"],
      activeSessionId: null,
      view: "personal" as const,
    };
    expect(
      resolveChatHandoffAction({
        ...common,
        assistantsLoaded: false,
        activeAssistantId: null,
      }),
    ).toBe("wait");
    expect(
      resolveChatHandoffAction({
        ...common,
        assistantsLoaded: true,
        activeAssistantId: "assistant-1",
      }),
    ).toBe("wait");
    expect(
      resolveChatHandoffAction({
        ...common,
        assistantsLoaded: true,
        activeAssistantId: "assistant-2",
      }),
    ).toBe("send");
    expect(
      resolveChatHandoffAction({
        ...common,
        assistantsLoaded: true,
        assistantIds: ["assistant-1"],
        activeAssistantId: "assistant-1",
      }),
    ).toBe("prefill");
  });

  it("drops a handoff rather than injecting it into an existing thread or room", () => {
    expect(
      resolveChatHandoffAction({
        handoff: base,
        assistantsLoaded: true,
        assistantIds: [base.assistantId],
        activeAssistantId: base.assistantId,
        activeSessionId: "session-1",
        view: "personal",
      }),
    ).toBe("drop");
    expect(
      resolveChatHandoffAction({
        handoff: base,
        assistantsLoaded: true,
        assistantIds: [base.assistantId],
        activeAssistantId: base.assistantId,
        activeSessionId: null,
        view: "workspace",
      }),
    ).toBe("drop");
  });
});
