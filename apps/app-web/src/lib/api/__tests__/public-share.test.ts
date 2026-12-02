import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  fetchPublicPageFor, getPublicRecordingMediaUrl, getPublicRecordingTranscript,
  getSitePage, listGuestComments, publicMediaUrlFor, publicStreamUrlFor,
} from "../public-share";

vi.mock("@/lib/runtime-public-config", () => ({ publicRuntimeConfig: () => ({ apiUrl: "" }) }));
vi.mock("@/lib/internal-api-url", () => ({ INTERNAL_API_URL: "http://private" }));

const fetchMock = vi.fn();
const link = { kind: "link", token: "a/b", pageId: "x y&" } as const;
beforeEach(() => {
  fetchMock.mockReset().mockResolvedValue({ ok: true, json: async () => ({}) });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

it("escapes path segments and keeps the endpoint-specific query order", async () => {
  const base = "/api/public/pages/a%2Fb";
  expect(publicMediaUrlFor(link, "b?#")).toBe(`${base}/media/b%3F%23?page=x%20y%26`);
  expect(publicStreamUrlFor({ kind: "published", pageId: "a/b" })).toBe("/api/public/published/a%2Fb/stream");
  await getPublicRecordingTranscript(link);
  expect(fetchMock).toHaveBeenLastCalledWith(`${base}/recording/transcript?page=x%20y%26&fromIndex=0`, { cache: "no-store" });
  await listGuestComments(link, "g=+");
  expect(fetchMock).toHaveBeenLastCalledWith(`${base}/comments?guestSessionToken=g%3D%2B&page=x%20y%26`, { cache: "no-store" });
});

it("reads site pages by path on the private origin, following redirects only in the browser", async () => {
  fetchMock.mockResolvedValue({ ok: true, json: async () => ({ redirect: "/new" }) });
  const site = { kind: "site", host: "docs:80", path: "/a b", pageId: "ignored" } as const;
  const path = "/api/public/sites/docs%3A80/page?path=%2Fa%20b";
  const signal = new AbortController().signal;
  await expect(getSitePage(site.host, site.path, { signal })).resolves.toEqual({ kind: "redirect", location: "/new" });
  expect(fetchMock).toHaveBeenLastCalledWith(`http://private${path}`, { cache: "no-store", signal });
  await expect(fetchPublicPageFor(site)).resolves.toBeNull();
  const replace = vi.fn();
  vi.stubGlobal("window", { location: { replace } });
  await expect(fetchPublicPageFor(site, { signal })).resolves.toBeNull();
  expect(fetchMock).toHaveBeenLastCalledWith(path, { cache: "no-store", signal });
  expect(replace).toHaveBeenCalledWith("/new");
});

it("keeps recording errors distinct from nullable page reads", async () => {
  fetchMock.mockResolvedValue({ ok: false });
  await expect(getPublicRecordingMediaUrl(link)).rejects.toThrow("Could not load the audio");
  await expect(getPublicRecordingTranscript(link)).rejects.toThrow("Could not load the transcript");
  const error = new SyntaxError("invalid JSON");
  fetchMock.mockResolvedValue({ ok: true, json: async () => { throw error; } });
  await expect(getPublicRecordingTranscript(link)).rejects.toBe(error);
  await expect(fetchPublicPageFor(link)).resolves.toBeNull();
  await expect(listGuestComments(link, "guest")).resolves.toEqual([]);
});
