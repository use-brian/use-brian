// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { en } from "@/lib/i18n/dictionaries/en";
import { FeedInsights } from "../feed-insights";

vi.mock("next/navigation", () => ({ useParams: () => ({ platform: "threads" }) }));
vi.mock("@/lib/feed-nav", () => ({ feedPath: () => "/feed" }));
vi.mock("@/lib/i18n/client", () => ({ useT: () => en }));
vi.mock("@/contexts/feed-profiles-context", () => {
  const profiles = [{ platform: "threads", assistantId: "a", platformHandle: "acme" }];
  return { useFeedWorkspace: () => ({ profiles }) };
});
vi.mock("@/lib/api/feed", () => ({
  fetchFeedMentions: async () => [],
  fetchFeedInsights: async () => ({ posts: ["A", "B", "C", "D", "E"].map(text => ({
    id: text, kind: "post", text, insights: {},
  })) }),
}));

it("[COMP:app-web/feed-insights] redistributes cards in reading order at each breakpoint and releases listeners", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const lg = Object.assign(new EventTarget(), { matches: false });
  const xxl = Object.assign(new EventTarget(), { matches: false });
  const removals = [lg, xxl].map(query => vi.spyOn(query, "removeEventListener"));
  vi.stubGlobal("matchMedia", (query: string) => {
    if (query === "(min-width: 1024px)") return lg;
    if (query === "(min-width: 1536px)") return xxl;
    throw new Error(`Unexpected query: ${query}`);
  });
  const host = document.createElement("div");
  const root = createRoot(host);
  const columns = () => Array.from(host.querySelectorAll("ul"), list =>
    Array.from(list.querySelectorAll("li > p"), p => p.textContent));
  const change = (query: typeof lg, matches: boolean) => act(() => {
    query.matches = matches;
    query.dispatchEvent(new Event("change"));
  });
  try {
    await act(async () => { root.render(<FeedInsights />); });
    expect(columns()).toEqual([["A", "B", "C", "D", "E"]]);
    change(lg, true);
    expect(columns()).toEqual([["A", "C", "E"], ["B", "D"]]);
    change(xxl, true);
    expect(columns()).toEqual([["A", "D"], ["B", "E"], ["C"]]);
    change(xxl, false);
    change(lg, false);
    expect(columns()).toEqual([["A", "B", "C", "D", "E"]]);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
  for (const remove of removals) expect(remove).toHaveBeenCalledWith("change", expect.any(Function));
});
