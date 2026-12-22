// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, it, expect, vi } from "vitest";
const fixture = vi.hoisted(() => ({ viewerId: "a" }));
vi.mock("../application-write-authority", () => ({ currentOfflineWriteAuthority: () => ({ apiOrigin: "https://api.example", viewerId: fixture.viewerId }) }));
import { useDurableDraft } from "../use-durable-draft";
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
describe("[COMP:app-web/durable-draft] restart and identity", () => {
  it("moves an editor across session adoption, not navigation, account switches or occupied drafts", async () => {
    localStorage.clear(); fixture.viewerId = "a";
    const root = createRoot(document.createElement("div"));
    let draft!: ReturnType<typeof useDurableDraft>;
    function Harness({ id }: { id: string }) { draft = useDurableDraft("workspace", `chat:${id}`); return null; }
    const show = (id: string) => act(async () => root.render(<Harness id={id} />));
    await show("taken"); act(() => draft[1]("other"));
    await show("new"); act(() => draft[1]("unsent"));
    const [, clear, , adopt] = draft;
    expect(adopt("chat:taken")).toBe(false);
    fixture.viewerId = "b"; expect(adopt("chat:session")).toBe(false);
    fixture.viewerId = "a"; act(() => { expect(adopt("chat:session")).toBe(true); });
    await show("session"); expect(draft[0]).toBe("unsent");
    expect(Object.values(localStorage).filter(text => text === "unsent")).toHaveLength(1);
    act(() => clear("")); expect(draft[0]).toBe("");
    await show("taken"); act(() => clear("")); expect(draft[0]).toBe("other");
    await show("new"); expect(draft[0]).toBe("");
    act(() => draft[1]("keep"));
    const fail = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
    act(() => { draft[3]("chat:failed"); });
    await show("failed"); expect(draft[0]).toBe("keep"); expect(draft[2]).toBe(true);
    expect(Object.values(localStorage)).toContain("keep");
    fail.mockRestore(); act(() => root.unmount());
  });
  it("persists before returning, restores after remount, isolates accounts and reports quota failure", async () => {
    localStorage.clear(); fixture.viewerId = "a";
    const el = document.createElement("div"); let root = createRoot(el);
    let draft!: ReturnType<typeof useDurableDraft>;
    function Harness() { draft = useDurableDraft("workspace", "page:one", fixture.viewerId); return null; }
    await act(async () => root.render(<Harness />));
    act(() => draft[1]("Unsent offline text"));
    expect(Object.values(localStorage)).toContain("Unsent offline text");
    act(() => root.unmount()); root = createRoot(el);
    await act(async () => root.render(<Harness />)); expect(draft[0]).toBe("Unsent offline text");
    const oldSetter = draft[1]; fixture.viewerId = "b";
    await act(async () => root.render(<Harness />)); expect(draft[0]).toBe("");
    act(() => oldSetter(""));
    fixture.viewerId = "a"; await act(async () => root.render(<Harness />)); expect(draft[0]).toBe("Unsent offline text");
    const fail = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
    act(() => draft[1]("Still in editor")); expect(draft[0]).toBe("Still in editor"); expect(draft[2]).toBe(true);
    fail.mockRestore(); act(() => root.unmount());
  });
});
