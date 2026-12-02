import { expect, it, vi } from "vitest";
import { authFetch } from "@/lib/auth-fetch";
import { deleteBrainRow } from "./brain-inbox";
import { updateBrainKeyMaxClearance } from "./brain-keys";
import { setSkillAccess } from "./skills";

vi.mock("@/lib/auth-fetch", () => ({ authFetch: vi.fn() }));

it("omits the JSON header and body for a deletion without feedback", async () => {
  vi.mocked(authFetch).mockResolvedValueOnce(new Response(null, { status: 204 }));
  await expect(deleteBrainRow("w", "task", "a/b", { reason: " " })).resolves.toEqual({ ok: true });
  expect(authFetch).toHaveBeenLastCalledWith(expect.stringMatching(/\/w\/task\/a%2Fb$/), { method: "DELETE" });
});

it("sends normalized feedback and preserves the inbox fallback on invalid JSON", async () => {
  vi.mocked(authFetch).mockResolvedValueOnce(new Response("invalid", { status: 409 }));
  await expect(deleteBrainRow("w", "task", "r", { reason: " duplicate ", createRule: true }))
    .resolves.toEqual({ ok: false, error: "Delete failed (409)" });
  expect(authFetch).toHaveBeenLastCalledWith(expect.any(String), {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: '{"reason":"duplicate","create_rule":true}',
  });
});

it("throws the server's error for a rejected key mutation", async () => {
  vi.mocked(authFetch).mockResolvedValueOnce(Response.json({ error: "limit exceeded" }, { status: 403 }));
  await expect(updateBrainKeyMaxClearance("w", "k", null)).rejects.toThrow("limit exceeded");
});

it("returns status for denied skill access but propagates a network failure", async () => {
  const offline = new TypeError("offline");
  vi.mocked(authFetch)
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockRejectedValueOnce(offline);
  const scope = { allAssistants: true } as const;
  await expect(setSkillAccess("id", scope)).resolves.toEqual({
    ok: false, status: 403, error: "Failed to update skill access",
  });
  await expect(setSkillAccess("id", scope)).rejects.toBe(offline);
});
