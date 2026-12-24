import { QWEN_CODING_PLAN, type PersonalPlanSelector } from "@use-brian/shared/model-registry";
import { z } from "zod";
import { authFetch } from "@/lib/auth-fetch";
import { publicRuntimeConfig } from "@/lib/runtime-public-config";

// Only this projection can enter the surface cache, even if the response changes.
const status = z.object({ enabled: z.boolean(), connected: z.boolean(),
  hasDeploymentProvider: z.boolean().optional(),
  fallback: z.object({ fallbackProfileId: z.string().nullable(), useDeployment: z.boolean() }).optional(),
  candidates: z.array(z.object({ id: z.string(), name: z.string() })).optional(),
});
type CodingPlanStatus = z.infer<typeof status>;

// Only fixed categories cross into the UI. Never display an upstream body,
// unknown code, or exception message: any of them may contain a bearer.
const failureCode = z.enum([
  "invalid_coding_plan_key", "endpoint_auth_failed", "endpoint_access_denied", "endpoint_limited",
  "endpoint_model_missing", "endpoint_unreachable", "endpoint_timeout", "endpoint_tools_unsupported",
  "endpoint_invalid_response", "coding_plan_unavailable", "viewer_changed",
]);
export class CodingPlanRequestError extends Error {
  constructor(readonly code: z.infer<typeof failureCode>) { super(code); }
}

export async function codingPlanRequest(workspaceId: string, viewerId: string, action: "status" | "disconnect" | { apiKey: string } | { fallback: NonNullable<CodingPlanStatus["fallback"]> }, plan: PersonalPlanSelector = QWEN_CODING_PLAN.selector) {
  const base = publicRuntimeConfig().apiUrl ?? "http://localhost:4000";
  const path = plan === QWEN_CODING_PLAN.selector ? `me/${plan}` : plan;
  const response = await authFetch(`${base}/api/workspaces/${encodeURIComponent(workspaceId)}/${path}?viewerId=${encodeURIComponent(viewerId)}`, {
    cache: "no-store", redirect: "error",
    ...(typeof action === "string" ? { method: action === "status" ? "GET" : "DELETE" } : {
      method: "fallback" in action ? "PATCH" : "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify("fallback" in action ? action.fallback : { apiKey: action.apiKey }),
    }),
  }, viewerId);
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) throw new CodingPlanRequestError("viewer_changed");
    const body = await response.json().catch(() => null);
    const code = failureCode.safeParse(body?.code);
    if (code.success) throw new CodingPlanRequestError(code.data);
    throw new Error("coding_plan_request_failed");
  }
  return status.parse(await response.json());
}
