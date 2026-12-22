import { QWEN_CODING_PLAN, type PersonalPlanSelector } from "@use-brian/shared/model-registry";
import { z } from "zod";
import { authFetch } from "@/lib/auth-fetch";
import { publicRuntimeConfig } from "@/lib/runtime-public-config";

// Only this projection can enter the surface cache, even if the response changes.
const status = z.object({ enabled: z.boolean(), connected: z.boolean() });
export type CodingPlanStatus = z.infer<typeof status>;

export async function codingPlanRequest(workspaceId: string, viewerId: string, action: "status" | "disconnect" | { apiKey: string }, plan: PersonalPlanSelector = QWEN_CODING_PLAN.selector) {
  const base = publicRuntimeConfig().apiUrl ?? "http://localhost:4000";
  const response = await authFetch(`${base}/api/workspaces/${encodeURIComponent(workspaceId)}/me/${plan}?viewerId=${encodeURIComponent(viewerId)}`, {
    cache: "no-store", redirect: "error",
    ...(typeof action === "string" ? { method: action === "status" ? "GET" : "DELETE" } : {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ apiKey: action.apiKey }),
    }),
  }, viewerId);
  if (!response.ok) throw new Error("coding_plan_request_failed");
  return status.parse(await response.json());
}
